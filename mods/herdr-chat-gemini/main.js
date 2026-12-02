// herdr-chat-gemini: opens a Gemini chat (herdr-chat with Antigravity as its agent).
//
// Herdr's mod.open takes only a mod's name, so a key can't ask herdr-chat for a Gemini chat
// itself. This launcher, opened by name (Shift+Cmd+G), opens herdr-chat's own launcher with
// {backend: "antigravity"} and closes; herdr-chat does the rest (see its README, "Gemini chats").

import { View, div } from "gpui-kit";
import { props, openOverlay, closeOverlay, checking } from "herdr";

export const GEMINI_LAUNCH = { mod: "herdr-chat", kind: "popup", width: 2, height: 2, frame: "none", props: { backend: "antigravity" } };

export default class GeminiLauncher extends View {
  init() {
    if (checking()) return;
    openOverlay(GEMINI_LAUNCH);
    const own = props()?.overlay;
    if (own) closeOverlay(own);
  }

  render() { return div(); }
}
