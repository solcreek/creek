import { canStartBrowserLogin } from "./config.js";

// Only advertise a flow that can save the active credential.
export function browserSignup() {
  if (!canStartBrowserLogin()) return;
  return {
    command: "creek login --browser --json",
    description:
      "Ask the user to sign up or sign in and approve Creek CLI in their local browser. Never request credentials in chat.",
    requiresLocalBrowser: true,
    check: "creek whoami --json",
  };
}
