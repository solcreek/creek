import { useEffect } from "react";
import { Link, useLocation, useNavigate } from "@tanstack/react-router";
import { useQueryClient } from "@tanstack/react-query";
import {
  Sidebar,
  SidebarContent,
  SidebarFooter,
  SidebarGroup,
  SidebarGroupLabel,
  SidebarHeader,
  SidebarMenu,
  SidebarMenuButton,
  SidebarMenuItem,
  SidebarRail,
  useSidebar,
} from "@solcreek/ui/components/sidebar";
import {
  Menu,
  MenuPopup,
  MenuGroup,
  MenuItem,
  MenuGroupLabel,
  MenuRadioGroup,
  MenuRadioItem,
  MenuSeparator,
  MenuTrigger,
} from "@solcreek/ui/components/menu";
import {
  Folder,
  Database,
  HardDrive,
  Archive,
  Sparkles,
  Rocket,
  Settings,
  Key,
  Server,
  ChevronsUpDown,
  LogOut,
  Check,
} from "lucide-react";
import { authClient, useSession, useActiveOrganization, useCurrentTeam } from "@/lib/auth";
import { useFeatures, useApiMode } from "@/lib/api-context";
import { setThemePreference, useThemePreference, type ThemePreference } from "@/lib/theme";

const PLATFORM_ITEMS = [{ to: "/projects" as const, label: "Projects", icon: Folder }];

const SETTINGS_ITEMS = [
  { to: "/settings" as const, label: "Settings", icon: Settings },
  { to: "/api-keys" as const, label: "API Keys", icon: Key },
];

const RESOURCE_ITEMS = [
  { to: "/resources/database" as const, label: "Database", icon: Database },
  { to: "/resources/storage" as const, label: "Storage", icon: HardDrive },
  { to: "/resources/cache" as const, label: "Cache", icon: Archive },
  { to: "/resources/ai" as const, label: "AI", icon: Sparkles },
];

export function AppSidebar() {
  const mode = useApiMode();
  const features = useFeatures();
  const location = useLocation();
  const { setOpenMobile } = useSidebar();

  // On mobile the sidebar is a sheet over the page: close it once a link
  // has navigated, or it keeps covering the page the user just picked.
  useEffect(() => {
    setOpenMobile(false);
  }, [location.pathname, setOpenMobile]);

  // Tapping the page already shown does not change the pathname, so the
  // effect above never fires: close on any nav-link click as well.
  const closeOnLinkClick = (event: React.MouseEvent) => {
    if ((event.target as HTMLElement).closest("a")) setOpenMobile(false);
  };

  return (
    <Sidebar>
      <SidebarHeader>
        <SidebarMenu>
          <SidebarMenuItem>
            {features.teams ? <TeamSwitcher /> : <CreekdBranding />}
          </SidebarMenuItem>
        </SidebarMenu>
      </SidebarHeader>

      <SidebarContent onClick={closeOnLinkClick}>
        <SidebarGroup>
          <SidebarGroupLabel>{mode === "creekd" ? "Apps" : "Platform"}</SidebarGroupLabel>
          <SidebarMenu>
            {PLATFORM_ITEMS.map((item) => {
              const isActive = location.pathname.startsWith(item.to);
              return (
                <SidebarMenuItem key={item.to}>
                  <SidebarMenuButton isActive={isActive} render={<Link to={item.to} />}>
                    <item.icon />
                    <span>{mode === "creekd" ? "Apps" : item.label}</span>
                  </SidebarMenuButton>
                </SidebarMenuItem>
              );
            })}
          </SidebarMenu>
        </SidebarGroup>

        {features.resources && (
          <SidebarGroup>
            <SidebarGroupLabel>Resources</SidebarGroupLabel>
            <SidebarMenu>
              <ResourcesNav pathname={location.pathname} />
            </SidebarMenu>
          </SidebarGroup>
        )}

        {features.auth && (
          <SidebarGroup>
            <SidebarGroupLabel>Account</SidebarGroupLabel>
            <SidebarMenu>
              {SETTINGS_ITEMS.map((item) => {
                if (item.to === "/api-keys" && !features.apiKeys) return null;
                const isActive = location.pathname.startsWith(item.to);
                return (
                  <SidebarMenuItem key={item.to}>
                    <SidebarMenuButton isActive={isActive} render={<Link to={item.to} />}>
                      <item.icon />
                      <span>{item.label}</span>
                    </SidebarMenuButton>
                  </SidebarMenuItem>
                );
              })}
            </SidebarMenu>
          </SidebarGroup>
        )}
      </SidebarContent>

      {features.auth && <UserFooter />}

      <SidebarRail />
    </Sidebar>
  );
}

function UserFooter() {
  const { data: session } = useSession();
  const { setOpenMobile } = useSidebar();
  const theme = useThemePreference();
  const user = session?.user;
  // Same as the nav: picking the page already shown must still close the sheet.
  const closeSheet = () => setOpenMobile(false);
  const initials =
    user?.name
      ?.split(" ")
      .map((n) => n[0])
      .join("")
      .slice(0, 2)
      .toUpperCase() ?? "?";

  return (
    <SidebarFooter>
      <SidebarMenu>
        <SidebarMenuItem>
          <Menu>
            <MenuTrigger
              render={
                <SidebarMenuButton size="lg">
                  <div className="flex size-8 items-center justify-center rounded-lg bg-secondary text-xs font-semibold">
                    {initials}
                  </div>
                  <div className="grid flex-1 text-left text-sm leading-tight">
                    <span className="truncate font-semibold">{user?.name}</span>
                    <span className="truncate text-xs text-muted-foreground">{user?.email}</span>
                  </div>
                  <ChevronsUpDown className="ml-auto size-4" />
                </SidebarMenuButton>
              }
            />
            <MenuPopup className="min-w-56" side="top" align="start">
              <MenuGroup>
                <MenuGroupLabel>
                  <div className="flex items-center gap-2 py-1">
                    <div className="flex size-8 items-center justify-center rounded-lg bg-secondary text-xs font-semibold">
                      {initials}
                    </div>
                    <div className="grid text-left text-sm leading-tight">
                      <span className="truncate font-semibold">{user?.name}</span>
                      <span className="truncate text-xs text-muted-foreground">{user?.email}</span>
                    </div>
                  </div>
                </MenuGroupLabel>
              </MenuGroup>
              <MenuSeparator />
              <MenuGroup>
                <MenuItem render={<Link to="/settings" />} onClick={closeSheet}>
                  <Settings className="mr-2 size-4" />
                  Settings
                </MenuItem>
                <MenuItem render={<Link to="/api-keys" />} onClick={closeSheet}>
                  <Key className="mr-2 size-4" />
                  API Keys
                </MenuItem>
              </MenuGroup>
              <MenuSeparator />
              <MenuGroup>
                <MenuGroupLabel>Theme</MenuGroupLabel>
                <MenuRadioGroup
                  value={theme}
                  onValueChange={(v) => setThemePreference(v as ThemePreference)}
                >
                  <MenuRadioItem value="system">System</MenuRadioItem>
                  <MenuRadioItem value="light">Light</MenuRadioItem>
                  <MenuRadioItem value="dark">Dark</MenuRadioItem>
                </MenuRadioGroup>
              </MenuGroup>
              <MenuSeparator />
              <MenuItem onClick={() => authClient.signOut()}>
                <LogOut className="mr-2 size-4" />
                Sign out
              </MenuItem>
            </MenuPopup>
          </Menu>
        </SidebarMenuItem>
      </SidebarMenu>
    </SidebarFooter>
  );
}

function CreekdBranding() {
  return (
    <SidebarMenuButton size="lg">
      <div className="flex size-8 items-center justify-center rounded-lg bg-brand/20 text-brand">
        <Server className="size-4" />
      </div>
      <div className="grid flex-1 text-left text-sm leading-tight">
        <span className="truncate font-semibold">creek</span>
        <span className="truncate text-xs text-muted-foreground">self-hosted</span>
      </div>
    </SidebarMenuButton>
  );
}

function ResourcesNav({ pathname }: { pathname: string }) {
  return (
    <>
      {RESOURCE_ITEMS.map((item) => {
        const isActive = pathname === item.to || pathname.startsWith(item.to + "/");
        return (
          <SidebarMenuItem key={item.to}>
            <SidebarMenuButton isActive={isActive} render={<Link to={item.to} />}>
              <item.icon />
              <span>{item.label}</span>
            </SidebarMenuButton>
          </SidebarMenuItem>
        );
      })}
    </>
  );
}

const RESOURCE_LISTS = new Set(["database", "storage", "cache", "ai"]);

/**
 * Where to go after a team switch when the current page names one of the old
 * team's own things, which the new team does not have: a project, or a
 * resource (/resources/<id>, not the shared per-kind lists). Null: stay.
 */
export function pageOfOneTeam(pathname: string): "/projects" | "/resources/database" | null {
  if (pathname.startsWith("/projects/")) return "/projects";
  const resource = /^\/resources\/([^/]+)\/?$/.exec(pathname);
  if (resource && !RESOURCE_LISTS.has(resource[1]!)) return "/resources/database";
  return null;
}

function TeamSwitcher() {
  const { data: activeOrg } = useActiveOrganization();
  const { data: orgs } = authClient.useListOrganizations();
  const orgList = (orgs as any[]) ?? [];
  const { team: displayOrg } = useCurrentTeam();
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const location = useLocation();

  // Everything cached belongs to the team being left: most queries are keyed
  // by path alone, so they would keep showing its projects and resources. A
  // project or resource page names one of the old team's own things, which the
  // new team does not have: leave it for a list (pageOfOneTeam). Then drop what nothing shows
  // and reset what is on screen, which refetches it for the new team (clear()
  // alone would leave mounted components holding the old team's answers).
  const switchTeam = async (organizationId: string) => {
    if (organizationId === activeOrg?.id) return;
    // Better Auth reports a failure in the result rather than throwing: then
    // the team has not changed, and neither should the page or its data.
    const result = await authClient.organization.setActive({ organizationId });
    if (result?.error) {
      console.error("[team] could not switch teams:", result.error);
      return;
    }
    const leaveTo = pageOfOneTeam(location.pathname);
    if (leaveTo) await navigate({ to: leaveTo });
    queryClient.removeQueries({ type: "inactive" });
    await queryClient.resetQueries();
  };

  return (
    <Menu>
      <MenuTrigger
        render={
          <SidebarMenuButton size="lg">
            <div className="flex size-8 items-center justify-center rounded-lg bg-brand/20 text-brand">
              <Rocket className="size-4" />
            </div>
            <div className="grid flex-1 text-left text-sm leading-tight">
              <span className="truncate font-semibold">{displayOrg?.name ?? "Select team"}</span>
              <span className="truncate text-xs text-muted-foreground">
                {displayOrg?.slug ?? ""}
              </span>
            </div>
            <ChevronsUpDown className="ml-auto size-4" />
          </SidebarMenuButton>
        }
      />
      <MenuPopup className="min-w-56" align="start">
        <MenuGroup>
          <MenuGroupLabel>Teams</MenuGroupLabel>
          {orgList.map((org: any) => (
            <MenuItem key={org.id} onClick={() => void switchTeam(org.id)}>
              <Rocket className="mr-2 size-4" />
              <span>{org.name}</span>
              {org.id === activeOrg?.id && <Check className="ml-auto size-4" />}
            </MenuItem>
          ))}
        </MenuGroup>
      </MenuPopup>
    </Menu>
  );
}
