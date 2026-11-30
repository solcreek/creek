import { describe, test, expect } from "vitest";
import { act, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { http, HttpResponse } from "msw";
import { notifyManager } from "@tanstack/react-query";
import { renderDashboardApp } from "./render.js";
import { server } from "./mocks/server.js";
import {
  splitList,
  type AccessStatus,
} from "../routes/_authenticated/-components/protection/shared.js";

const API_URL = "http://localhost:8787";
const ACCESS_URL = `${API_URL}/projects/proj-1/access`;
const ACCOUNT = "a".repeat(32);

const CONNECTED = {
  configured: true,
  connected: true,
  accounts: [{ id: ACCOUNT, name: "Acme" }],
  grantedScopes: ["access.write"],
  connectedByUserId: "user-1",
  createdAt: 0,
  updatedAt: 0,
  needsReauth: false,
};

const MANAGED: AccessStatus = {
  protected: true,
  teamDomain: "acme.cloudflareaccess.com",
  aud: "ab".repeat(32),
  bypassPaths: ["/health"],
  hostnames: ["app.acme.com"],
  managed: {
    accountId: ACCOUNT,
    emails: ["guest@partner.io"],
    emailDomains: ["acme.com"],
    teamMembers: true,
    memberEmails: ["owner@acme.com"],
    appliedMemberEmails: ["owner@acme.com"],
    outOfSync: { hostnames: false, members: false },
    loginMethods: [],
  },
  noMailDomains: [],
  noMxDomains: [],
};

const OTP = { id: "otp-id", name: "One-time PIN", type: "onetimepin" };
const GOOGLE = { id: "google-id", name: "Google Workspace", type: "google-apps" };

/** MANAGED, with the account's login methods and the saved choice. */
function withMethods(chosen: string[], all: (typeof OTP)[] | null = [OTP, GOOGLE]): AccessStatus {
  return {
    ...MANAGED,
    managed: { ...(MANAGED as any).managed, loginMethods: chosen },
    accountLoginMethods: all,
  } as AccessStatus;
}

function mock(access: AccessStatus, cloudflare: object = CONNECTED) {
  server.use(
    http.get(ACCESS_URL, () => HttpResponse.json(access)),
    http.get(`${API_URL}/integrations/cloudflare`, () => HttpResponse.json(cloudflare)),
  );
}

async function openPanel() {
  renderDashboardApp("/projects/proj-1/settings");
  const heading = await screen.findByRole("heading", { name: "Protection" });
  return within(heading.closest("section")!);
}

describe("ProtectionPanel", () => {
  test("without a custom domain it says to add one first", async () => {
    mock({ protected: false, hostnames: [] });
    const panel = await openPanel();
    expect(await panel.findByText(/Add a custom domain first/)).toBeInTheDocument();
    expect(panel.queryByRole("button", { name: /Protect/ })).toBeNull();
  });

  test("without a Cloudflare connection it points to Settings", async () => {
    mock({ protected: false, hostnames: ["app.acme.com"] }, { configured: true, connected: false });
    const panel = await openPanel();
    expect(await panel.findByRole("link", { name: "Settings → Cloudflare" })).toHaveAttribute(
      "href",
      "/settings",
    );
    expect(panel.queryByRole("button", { name: /Protect/ })).toBeNull();
  });

  test("turning it on sends who may sign in and the public paths", async () => {
    let body: unknown;
    mock({ protected: false, hostnames: ["app.acme.com"] });
    server.use(
      http.put(`${ACCESS_URL}/managed`, async ({ request }) => {
        body = await request.json();
        mock(MANAGED);
        return HttpResponse.json({ ok: true });
      }),
    );
    const panel = await openPanel();

    await userEvent.click(
      await panel.findByRole("button", { name: "Protect with Cloudflare Access" }),
    );
    expect(panel.getByRole("checkbox", { name: "Everyone on this team" })).toBeChecked();
    await userEvent.type(panel.getByLabelText("Other people's emails"), "a@x.io, b@y.io");
    await userEvent.type(panel.getByLabelText("Public paths"), "/health");
    await userEvent.click(panel.getByRole("button", { name: "Turn on protection" }));

    expect(await panel.findByText("Protected by Cloudflare Access")).toBeInTheDocument();
    expect(body).toEqual({
      accountId: ACCOUNT,
      emails: ["a@x.io", "b@y.io"],
      emailDomains: [],
      teamMembers: true,
      bypassPaths: ["/health"],
    });
  });

  test("nobody to let in is refused before anything is sent", async () => {
    let puts = 0;
    mock({ protected: false, hostnames: ["app.acme.com"] });
    server.use(
      http.put(`${ACCESS_URL}/managed`, () => {
        puts += 1;
        return HttpResponse.json({ ok: true });
      }),
    );
    const panel = await openPanel();

    await userEvent.click(
      await panel.findByRole("button", { name: "Protect with Cloudflare Access" }),
    );
    await userEvent.click(panel.getByRole("checkbox", { name: "Everyone on this team" }));
    await userEvent.click(panel.getByRole("button", { name: "Turn on protection" }));

    expect(await panel.findByText(/Say who can sign in/)).toBeInTheDocument();
    expect(puts).toBe(0);
  });

  test("a refusal with a Cloudflare setup link shows the link", async () => {
    mock({ protected: false, hostnames: ["app.acme.com"] });
    const setupUrl = `https://dash.cloudflare.com/${ACCOUNT}/one/onboarding`;
    server.use(
      http.put(`${ACCESS_URL}/managed`, () =>
        HttpResponse.json(
          { error: "zero_trust_setup_required", message: "Set up Zero Trust first.", setupUrl },
          { status: 409 },
        ),
      ),
    );
    const panel = await openPanel();

    await userEvent.click(
      await panel.findByRole("button", { name: "Protect with Cloudflare Access" }),
    );
    await userEvent.click(panel.getByRole("button", { name: "Turn on protection" }));

    expect(await panel.findByText("Set up Zero Trust first.")).toBeInTheDocument();
    expect(panel.getByRole("link", { name: /Open Cloudflare/ })).toHaveAttribute("href", setupUrl);
  });

  test("a managed setup lists everyone who can sign in and explains the PIN", async () => {
    mock(MANAGED);
    const panel = await openPanel();

    expect(await panel.findByText("Everyone on this team")).toBeInTheDocument();
    expect(panel.getByText("owner@acme.com")).toBeInTheDocument();
    expect(panel.getByText("guest@partner.io")).toBeInTheDocument();
    expect(panel.getByText("@acme.com")).toBeInTheDocument();
    expect(panel.getByText("/health")).toBeInTheDocument();
    expect(
      panel.getByText(/Cloudflare sends it only to addresses on this list/),
    ).toBeInTheDocument();
    expect(panel.queryByRole("button", { name: "Update Cloudflare" })).toBeNull();
  });

  test("points to Cloudflare for ending someone's sessions, and says it reaches every app", async () => {
    mock(MANAGED);
    const panel = await openPanel();

    const link = await panel.findByRole("link", { name: "Cloudflare" });
    expect(link).toHaveAttribute("href", `https://dash.cloudflare.com/${ACCOUNT}`);
    expect(link).toHaveAttribute("target", "_blank");
    const hint = link.closest("p")!;
    // The route (and its list) is cached up to 60 s: never promise the next request.
    expect(hint).toHaveTextContent("out of this project within 10 seconds");
    expect(hint).toHaveTextContent("Team & Resources → Users");
    expect(hint).toHaveTextContent("Action → Revoke");
    expect(hint).toHaveTextContent("every Access application in this account");
  });

  test("domains that cannot receive mail are named", async () => {
    mock({ ...MANAGED, noMailDomains: ["gone.dev"] } as AccessStatus);
    const panel = await openPanel();
    expect(await panel.findByText(/cannot receive email/)).toBeInTheDocument();
    expect(panel.getByText("gone.dev")).toBeInTheDocument();
    expect(panel.queryByText(/no mail server \(MX\) record/)).toBeNull();
  });

  test("domains without an MX record get the softer warning", async () => {
    mock({ ...MANAGED, noMxDomains: ["creek.dev"] } as AccessStatus);
    const panel = await openPanel();
    expect(await panel.findByText(/no mail server \(MX\) record/)).toBeInTheDocument();
    expect(panel.getByText("creek.dev")).toBeInTheDocument();
    expect(panel.queryByText(/cannot receive email/)).toBeNull();
  });

  test("out of sync: one click sends the current settings again", async () => {
    let body: unknown;
    const stale = {
      ...MANAGED,
      managed: { ...(MANAGED as any).managed, outOfSync: { hostnames: true, members: true } },
    } as AccessStatus;
    mock(stale);
    server.use(
      http.put(`${ACCESS_URL}/managed`, async ({ request }) => {
        body = await request.json();
        mock(MANAGED);
        return HttpResponse.json({ ok: true });
      }),
    );
    const panel = await openPanel();

    expect(await panel.findByText(/custom domains and team members changed/)).toBeInTheDocument();
    expect(panel.getByText(/does not cover yet is closed to everyone/)).toBeInTheDocument();
    await userEvent.click(panel.getByRole("button", { name: "Update Cloudflare" }));

    await waitFor(() =>
      expect(panel.queryByRole("button", { name: "Update Cloudflare" })).toBeNull(),
    );
    expect(body).toEqual({
      accountId: ACCOUNT,
      emails: ["guest@partner.io"],
      emailDomains: ["acme.com"],
      teamMembers: true,
      bypassPaths: ["/health"],
    });
  });

  test("members out of sync: names who can't sign in yet, and who left but is turned away", async () => {
    mock({
      ...MANAGED,
      managed: {
        ...(MANAGED as any).managed,
        memberEmails: ["new@other.io", "owner@acme.com"],
        appliedMemberEmails: ["left@other.io", "owner@acme.com"],
        outOfSync: { hostnames: false, members: true },
      },
    } as AccessStatus);
    const panel = await openPanel();

    const notYet = await panel.findByText(/Can't sign in until Cloudflare is updated/);
    expect(notYet).toHaveTextContent("new@other.io");
    expect(notYet).not.toHaveTextContent("owner@acme.com");
    const stillIn = panel.getByText(/No longer on the team: Creek turns them away within 10/);
    expect(stillIn).toHaveTextContent("left@other.io");
    expect(stillIn).not.toHaveTextContent("owner@acme.com");
  });

  test("members out of sync: someone an email or domain rule names is in neither line", async () => {
    // MANAGED lists guest@partner.io and everyone @acme.com: they get in either way.
    mock({
      ...MANAGED,
      managed: {
        ...(MANAGED as any).managed,
        memberEmails: ["new@acme.com", "owner@acme.com"],
        appliedMemberEmails: ["Guest@Partner.io", "owner@acme.com"],
        outOfSync: { hostnames: false, members: true },
      },
    } as AccessStatus);
    const panel = await openPanel();

    expect(await panel.findByText("Everyone on this team")).toBeInTheDocument();
    expect(panel.queryByText(/Can't sign in until Cloudflare is updated/)).toBeNull();
    expect(panel.queryByText(/No longer on the team/)).toBeNull();
  });

  test("a grant that may not free seats says so, and how to fix it", async () => {
    mock(MANAGED);
    const panel = await openPanel();
    const notice = await panel.findByText(/keeps their Zero Trust seat/);
    expect(within(notice).getByRole("link", { name: "Reconnect Cloudflare" })).toHaveAttribute(
      "href",
      "/settings",
    );
    // Creek ends no sessions any more: nothing about signing people out.
    expect(panel.queryByText(/signed in until their session ends/)).toBeNull();
  });

  test("a grant with the seat scopes shows no such notice", async () => {
    mock(MANAGED, {
      ...CONNECTED,
      grantedScopes: ["access.write", "access-users.read", "access-seats.write"],
    });
    const panel = await openPanel();
    expect(await panel.findByText("guest@partner.io")).toBeInTheDocument();
    expect(panel.queryByText(/keeps their Zero Trust seat/)).toBeNull();
    expect(panel.queryByRole("link", { name: "Reconnect Cloudflare" })).toBeNull();
  });

  test("shows the account's Zero Trust seats in use", async () => {
    mock({ ...MANAGED, seats: { used: 12, freePlanLimit: 50 } } as AccessStatus);
    const panel = await openPanel();
    expect(await panel.findByText(/12 taken in this account/)).toBeInTheDocument();
    expect(panel.queryByText(/Once every seat is taken/)).toBeNull();
  });

  test("warns as the seats near the Free plan's limit", async () => {
    mock({ ...MANAGED, seats: { used: 47, freePlanLimit: 50 } } as AccessStatus);
    const panel = await openPanel();
    expect(await panel.findByText(/47 Zero Trust seats taken/)).toBeInTheDocument();
    expect(panel.getByText(/Once every seat is taken, new people cannot sign in/)).toBeTruthy();
  });

  test("unreadable seats show nothing about seats", async () => {
    mock({ ...MANAGED, seats: null } as AccessStatus);
    const panel = await openPanel();
    expect(await panel.findByText("guest@partner.io")).toBeInTheDocument();
    expect(panel.queryByText("Zero Trust seats")).toBeNull();
  });

  test("members in sync: no drift lines", async () => {
    mock(MANAGED);
    const panel = await openPanel();
    expect(await panel.findByText("owner@acme.com")).toBeInTheDocument();
    expect(panel.queryByText(/until Cloudflare is updated/)).toBeNull();
  });

  test("members alone out of sync: no word about closed domains", async () => {
    mock({
      ...MANAGED,
      managed: { ...(MANAGED as any).managed, outOfSync: { hostnames: false, members: true } },
    } as AccessStatus);
    const panel = await openPanel();
    expect(await panel.findByText(/team members changed/)).toBeInTheDocument();
    expect(panel.queryByText(/closed to everyone/)).toBeNull();
  });

  test("a refused update keeps the Cloudflare setup link", async () => {
    const stale = {
      ...MANAGED,
      managed: { ...(MANAGED as any).managed, outOfSync: { hostnames: true, members: false } },
    } as AccessStatus;
    mock(stale);
    const setupUrl = `https://dash.cloudflare.com/${ACCOUNT}/one/settings/authentication`;
    server.use(
      http.put(`${ACCESS_URL}/managed`, () =>
        HttpResponse.json(
          { error: "login_method_required", message: "Add a login method.", setupUrl },
          { status: 409 },
        ),
      ),
    );
    const panel = await openPanel();

    await userEvent.click(await panel.findByRole("button", { name: "Update Cloudflare" }));

    expect(await panel.findByText(/Update failed: Add a login method\./)).toBeInTheDocument();
    expect(panel.getByRole("link", { name: /Open Cloudflare/ })).toHaveAttribute("href", setupUrl);
  });

  test("edit starts from the saved settings", async () => {
    mock(MANAGED);
    const panel = await openPanel();

    await userEvent.click(await panel.findByRole("button", { name: "Edit" }));
    expect(panel.getByLabelText("Other people's emails")).toHaveValue("guest@partner.io");
    expect(panel.getByLabelText("Everyone with an email on these domains")).toHaveValue("acme.com");
    expect(panel.getByLabelText("Public paths")).toHaveValue("/health");
    expect(panel.getByRole("button", { name: "Save" })).toBeInTheDocument();
  });

  test("turning it off needs a confirmation and reports applications left behind", async () => {
    let deletes = 0;
    mock(MANAGED);
    server.use(
      http.delete(ACCESS_URL, () => {
        deletes += 1;
        mock({ protected: false, hostnames: ["app.acme.com"] });
        return HttpResponse.json({
          ok: true,
          protected: false,
          cloudflareCleanup: {
            ok: false,
            message: "Protection is off, but Creek could not delete its Access applications.",
            accountId: ACCOUNT,
            appIds: ["app-1"],
          },
        });
      }),
    );
    const panel = await openPanel();

    await userEvent.click(await panel.findByRole("button", { name: "Turn off protection" }));
    expect(deletes).toBe(0);
    await userEvent.click(panel.getByRole("button", { name: "Confirm: turn off protection" }));

    expect(await panel.findByText(/could not delete its Access applications/)).toBeInTheDocument();
    expect(panel.getByText("app-1")).toBeInTheDocument();
    expect(
      await panel.findByRole("button", { name: "Protect with Cloudflare Access" }),
    ).toBeInTheDocument();
    expect(deletes).toBe(1);
  });

  test("a customer-made application is shown, and Creek can take it over", async () => {
    mock({ ...MANAGED, managed: null } as AccessStatus);
    const panel = await openPanel();

    expect(await panel.findByText(/Access application you made/)).toBeInTheDocument();
    expect(panel.getByText("ab".repeat(32))).toBeInTheDocument();
    await userEvent.click(panel.getByRole("button", { name: "Let Creek manage it" }));
    expect(panel.getByRole("button", { name: "Turn on protection" })).toBeInTheDocument();
  });
});

describe("ProtectionPanel: adding Google sign-in", () => {
  const PLAIN_GOOGLE = { id: "new-google-id", name: "Google", type: "google" };
  const CLIENT_ID = "1234-abc.apps.googleusercontent.com";

  async function openForm(all: (typeof OTP)[] | null = [OTP]) {
    mock(withMethods([], all));
    const panel = await openPanel();
    await userEvent.click(await panel.findByRole("button", { name: "Edit" }));
    return panel;
  }

  async function fillAndAdd(panel: Awaited<ReturnType<typeof openPanel>>) {
    await userEvent.click(panel.getByRole("button", { name: "Add Google sign-in" }));
    await userEvent.type(panel.getByLabelText("Client ID"), CLIENT_ID);
    await userEvent.type(panel.getByLabelText("Client secret"), "s3cret");
    await userEvent.click(panel.getByRole("button", { name: "Add Google" }));
  }

  test("shows the redirect URI, adds Google, and the save sends people straight to it", async () => {
    let added: any = null;
    let sent: any = null;
    server.use(
      http.post(`${ACCESS_URL}/login-methods/google`, async ({ request }) => {
        added = await request.json();
        return HttpResponse.json({ ok: true, loginMethod: PLAIN_GOOGLE });
      }),
      http.put(`${ACCESS_URL}/managed`, async ({ request }) => {
        sent = await request.json();
        return HttpResponse.json({ ok: true });
      }),
    );
    const panel = await openForm();
    await userEvent.click(panel.getByRole("button", { name: "Add Google sign-in" }));
    expect(
      panel.getByText("https://acme.cloudflareaccess.com/cdn-cgi/access/callback"),
    ).toBeInTheDocument();
    await userEvent.type(panel.getByLabelText("Client ID"), CLIENT_ID);
    await userEvent.type(panel.getByLabelText("Client secret"), "s3cret");
    await userEvent.click(panel.getByRole("button", { name: "Add Google" }));

    await waitFor(() => expect(added).toEqual({ clientId: CLIENT_ID, clientSecret: "s3cret" }));
    expect(await panel.findByText(/Google sign-in is ready/)).toBeInTheDocument();
    expect(panel.getByRole("checkbox", { name: "Google" })).toBeChecked();
    expect(panel.getByRole("checkbox", { name: "One-time PIN" })).not.toBeChecked();
    expect(panel.queryByRole("button", { name: "Add Google sign-in" })).toBeNull();

    await userEvent.click(panel.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(sent).not.toBeNull());
    expect(sent.loginMethods).toEqual([PLAIN_GOOGLE.id]);
  });

  test("an account with no login method listed still gets Google chosen and sent", async () => {
    let sent: any = null;
    server.use(
      http.post(`${ACCESS_URL}/login-methods/google`, () =>
        HttpResponse.json({ ok: true, loginMethod: PLAIN_GOOGLE }),
      ),
      http.put(`${ACCESS_URL}/managed`, async ({ request }) => {
        sent = await request.json();
        return HttpResponse.json({ ok: true });
      }),
    );
    const panel = await openForm([]);
    await fillAndAdd(panel);
    expect(await panel.findByText(/Google sign-in is ready/)).toBeInTheDocument();
    expect(panel.getByRole("checkbox", { name: "Google" })).toBeChecked();
    await userEvent.click(panel.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(sent).not.toBeNull());
    expect(sent.loginMethods).toEqual([PLAIN_GOOGLE.id]);
  });

  test("the form cannot be saved while Google is being added", async () => {
    let finish!: () => void;
    const held = new Promise<void>((r) => (finish = r));
    let saved = false;
    server.use(
      http.post(`${ACCESS_URL}/login-methods/google`, async () => {
        await held;
        return HttpResponse.json({ ok: true, loginMethod: PLAIN_GOOGLE });
      }),
      http.put(`${ACCESS_URL}/managed`, () => {
        saved = true;
        return HttpResponse.json({ ok: true });
      }),
    );
    const panel = await openForm();
    await fillAndAdd(panel);
    const submit = panel.getByRole("button", { name: /Saving/ });
    expect(submit).toBeDisabled();
    await userEvent.click(submit);
    expect(saved).toBe(false);
    finish();
    expect(await panel.findByRole("button", { name: "Save" })).toBeEnabled();
    expect(panel.getByRole("checkbox", { name: "Google" })).toBeChecked();
  });

  test("an account that has Google sign-in already gets that one chosen", async () => {
    server.use(
      http.post(`${ACCESS_URL}/login-methods/google`, () =>
        HttpResponse.json(
          {
            error: "login_method_exists",
            message: "This Cloudflare account already has Google sign-in",
            loginMethod: { id: "theirs", name: "Our Google", type: "google" },
          },
          { status: 409 },
        ),
      ),
    );
    const panel = await openForm();
    await fillAndAdd(panel);
    expect(await panel.findByRole("checkbox", { name: "Our Google" })).toBeChecked();
  });

  test("a refusal is shown, and nothing is chosen", async () => {
    server.use(
      http.post(`${ACCESS_URL}/login-methods/google`, () =>
        HttpResponse.json(
          { error: "scope_missing", message: "Creek may not add login methods" },
          { status: 409 },
        ),
      ),
    );
    const panel = await openForm();
    await fillAndAdd(panel);
    expect(await panel.findByText(/Creek may not add login methods/)).toBeInTheDocument();
    expect(panel.queryByRole("checkbox", { name: "Google" })).toBeNull();
  });

  test("a list that turns readable while editing does not offer it", async () => {
    // Opened unreadable; the refresh brings a list that has Google already.
    mock(withMethods([], null));
    const { queryClient } = renderDashboardApp("/projects/proj-1/settings");
    const heading = await screen.findByRole("heading", { name: "Protection" });
    const panel = within(heading.closest("section")!);
    await userEvent.click(await panel.findByRole("button", { name: "Edit" }));
    server.use(http.get(ACCESS_URL, () => HttpResponse.json(withMethods([], [OTP, GOOGLE]))));
    const isAccess = (q: { queryKey: readonly unknown[] }) => q.queryKey[2] === "access";
    // Notify the panel within the act, so it has rendered the refreshed data
    // before the check (by default TanStack Query notifies on a later tick).
    notifyManager.setScheduler((cb) => cb());
    try {
      await act(() => queryClient.refetchQueries({ predicate: isAccess }));
    } finally {
      notifyManager.setScheduler((cb) => setTimeout(cb, 0));
    }
    const cached = queryClient.getQueriesData<any>({ predicate: isAccess })[0]![1];
    expect(cached.accountLoginMethods).toHaveLength(2);
    // Still editing: the missing offer is the form's doing, not a closed form.
    expect(panel.getByRole("button", { name: "Save" })).toBeInTheDocument();
    expect(panel.queryByRole("button", { name: "Add Google sign-in" })).toBeNull();
  });

  test.each([
    ["the account already signs in with Google", [OTP, GOOGLE]],
    ["the account's login methods cannot be read", null],
  ])("not offered when %s", async (_name, all) => {
    const panel = await openForm(all as (typeof OTP)[] | null);
    expect(panel.queryByRole("button", { name: "Add Google sign-in" })).toBeNull();
  });
});

describe("ProtectionPanel: how people sign in", () => {
  test("with no choice saved it offers any login method, naming them", async () => {
    mock(withMethods([]));
    const panel = await openPanel();
    expect(await panel.findByText("Any login method of the account")).toBeInTheDocument();
    expect(panel.getByText("One-time PIN, Google Workspace")).toBeInTheDocument();
  });

  test("one chosen: people go straight to it", async () => {
    mock(withMethods([GOOGLE.id]));
    const panel = await openPanel();
    expect(await panel.findByText("Straight to Google Workspace")).toBeInTheDocument();
  });

  test("an unreadable list names nothing, and claims nothing was removed", async () => {
    mock(withMethods([GOOGLE.id], null));
    const panel = await openPanel();
    expect(await panel.findByText(/Straight to the one login method chosen/)).toBeInTheDocument();
    expect(panel.getByText(/cannot read this account's login methods/)).toBeInTheDocument();
    expect(panel.queryByText(/no longer has/)).toBeNull();
  });

  test("a saved method the account no longer has is named as such", async () => {
    mock(withMethods(["gone-id", GOOGLE.id]));
    const panel = await openPanel();
    expect(
      await panel.findByText(
        "Choice of a login method the account no longer has, Google Workspace",
      ),
    ).toBeInTheDocument();
  });

  test("editing sends the checked methods; checking only Google sends just it", async () => {
    mock(withMethods([]));
    let sent: any = null;
    server.use(
      http.put(`${ACCESS_URL}/managed`, async ({ request }) => {
        sent = await request.json();
        return HttpResponse.json({ ok: true });
      }),
    );
    const panel = await openPanel();
    await userEvent.click(await panel.findByRole("button", { name: "Edit" }));
    expect(panel.getByText("How people sign in")).toBeInTheDocument();
    expect(panel.getByRole("checkbox", { name: "Google Workspace" })).not.toBeChecked();
    await userEvent.click(panel.getByRole("checkbox", { name: "Google Workspace" }));
    await userEvent.click(panel.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(sent).not.toBeNull());
    expect(sent.loginMethods).toEqual([GOOGLE.id]);
  });

  test("the edit form starts from the saved choice, and unchecking all sends []", async () => {
    mock(withMethods([GOOGLE.id]));
    let sent: any = null;
    server.use(
      http.put(`${ACCESS_URL}/managed`, async ({ request }) => {
        sent = await request.json();
        return HttpResponse.json({ ok: true });
      }),
    );
    const panel = await openPanel();
    await userEvent.click(await panel.findByRole("button", { name: "Edit" }));
    const google = panel.getByRole("checkbox", { name: "Google Workspace" });
    expect(google).toBeChecked();
    await userEvent.click(google);
    await userEvent.click(panel.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(sent).not.toBeNull());
    expect(sent.loginMethods).toEqual([]);
  });

  async function saveWithoutChoosing(all: (typeof OTP)[] | null) {
    mock(withMethods([], all));
    let sent: any = null;
    server.use(
      http.put(`${ACCESS_URL}/managed`, async ({ request }) => {
        sent = await request.json();
        return HttpResponse.json({ ok: true });
      }),
    );
    const panel = await openPanel();
    await userEvent.click(await panel.findByRole("button", { name: "Edit" }));
    expect(panel.queryByRole("checkbox", { name: "One-time PIN" })).toBeNull();
    await userEvent.click(panel.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(sent).not.toBeNull());
    return sent;
  }

  test("a list that becomes readable while editing changes nothing the save sends", async () => {
    mock(withMethods([GOOGLE.id], null));
    let sent: any = null;
    server.use(
      http.put(`${ACCESS_URL}/managed`, async ({ request }) => {
        sent = await request.json();
        return HttpResponse.json({ ok: true });
      }),
    );
    const { queryClient } = renderDashboardApp("/projects/proj-1/settings");
    const heading = await screen.findByRole("heading", { name: "Protection" });
    const panel = within(heading.closest("section")!);
    await userEvent.click(await panel.findByRole("button", { name: "Edit" }));
    expect(panel.queryByText("How people sign in")).toBeNull();

    // The list comes back on a background refresh, the form still open.
    server.use(http.get(ACCESS_URL, () => HttpResponse.json(withMethods([GOOGLE.id]))));
    const isAccess = (q: { queryKey: readonly unknown[] }) => q.queryKey[2] === "access";
    await act(() => queryClient.refetchQueries({ predicate: isAccess }));
    // The panel has the readable list now; the open form must not take it up.
    const cached = queryClient.getQueriesData<any>({ predicate: isAccess })[0]![1];
    expect(cached.accountLoginMethods).toHaveLength(2);

    expect(panel.queryByText("How people sign in")).toBeNull();
    await userEvent.click(panel.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(sent).not.toBeNull());
    expect(sent).not.toHaveProperty("loginMethods");
  });

  test("with one login method there is nothing to choose, and the save keeps what is saved", async () => {
    expect(await saveWithoutChoosing([OTP])).not.toHaveProperty("loginMethods");
  });

  test("with an unreadable list there is nothing to choose, and the save keeps what is saved", async () => {
    expect(await saveWithoutChoosing(null)).not.toHaveProperty("loginMethods");
  });
});

describe("ProtectionPanel: which team and project", () => {
  test("every request names the team the page shows", async () => {
    const seen: string[] = [];
    const record = (request: Request) =>
      seen.push(
        `${request.method} ${new URL(request.url).pathname} ${request.headers.get("x-creek-team")}`,
      );
    let protectedNow = false;
    server.use(
      http.get(ACCESS_URL, ({ request }) => {
        record(request);
        return HttpResponse.json(
          protectedNow ? MANAGED : { protected: false, hostnames: ["app.acme.com"] },
        );
      }),
      http.get(`${API_URL}/integrations/cloudflare`, ({ request }) => {
        record(request);
        return HttpResponse.json(CONNECTED);
      }),
      http.put(`${ACCESS_URL}/managed`, ({ request }) => {
        record(request);
        protectedNow = true;
        return HttpResponse.json({ ok: true });
      }),
      http.delete(ACCESS_URL, ({ request }) => {
        record(request);
        protectedNow = false;
        return HttpResponse.json({ ok: true, protected: false });
      }),
    );
    const panel = await openPanel();

    await userEvent.click(
      await panel.findByRole("button", { name: "Protect with Cloudflare Access" }),
    );
    await userEvent.click(panel.getByRole("button", { name: "Turn on protection" }));
    await userEvent.click(await panel.findByRole("button", { name: "Turn off protection" }));
    await userEvent.click(panel.getByRole("button", { name: "Confirm: turn off protection" }));
    await panel.findByRole("button", { name: "Protect with Cloudflare Access" });

    expect(seen).toContain("PUT /projects/proj-1/access/managed test-team");
    expect(seen).toContain("DELETE /projects/proj-1/access test-team");
    expect(seen.every((s) => s.endsWith(" test-team"))).toBe(true);
  });

  test("moving to another project drops an open form", async () => {
    server.use(
      http.get(`${API_URL}/projects/:projectId/access`, () =>
        HttpResponse.json({ protected: false, hostnames: ["app.acme.com"] }),
      ),
      http.get(`${API_URL}/integrations/cloudflare`, () => HttpResponse.json(CONNECTED)),
    );
    const { router } = renderDashboardApp("/projects/proj-1/settings");
    const section = () =>
      within(screen.getByRole("heading", { name: "Protection" }).closest("section")!);

    await screen.findByRole("heading", { name: "Protection" });
    await userEvent.click(
      await section().findByRole("button", { name: "Protect with Cloudflare Access" }),
    );
    await userEvent.type(section().getByLabelText("Other people's emails"), "a@x.io");

    await router.navigate({ to: "/projects/$projectId/settings", params: { projectId: "proj-2" } });

    expect(
      await section().findByRole("button", { name: "Protect with Cloudflare Access" }),
    ).toBeInTheDocument();
    expect(section().queryByLabelText("Other people's emails")).toBeNull();
  });
});

describe("splitList", () => {
  test("splits on lines and commas, trims, drops empties", () => {
    expect(splitList(" a@x.io,\n\n b@y.io ,")).toEqual(["a@x.io", "b@y.io"]);
  });
});
