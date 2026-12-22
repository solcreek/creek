import { DEFAULT_API_URL, getApiUrl, getTokenSource, sameApiUrl } from "./config.js";

// Only advertise the local onboarding flow when it could actually save
// the active credential. In particular, CREEK_TOKEN="" shadows a saved key.
export function browserSignup() {
  if (getTokenSource().source !== null || !sameApiUrl(getApiUrl(), DEFAULT_API_URL)) return;
  return {
    command: "creek login --browser --json",
    description:
      "Ask the user to sign up or sign in and approve Creek CLI in their local browser. Never request credentials in chat.",
    requiresLocalBrowser: true,
    check: "creek whoami --json",
  };
}
