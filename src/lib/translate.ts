import { Linking, Platform } from "react-native";

import TelevoTranslate from "../../modules/expo-televo-translate/src";

/** Translation is done by the phone's own translator: free, and Televo's
 * servers never see it. */
export const canTranslate =
  Platform.OS === "ios"
    ? !!TelevoTranslate?.isAvailable()
    : Platform.OS === "android" && Number(Platform.Version) >= 29;

export async function translateText(text: string): Promise<boolean> {
  try {
    if (Platform.OS === "ios") await TelevoTranslate?.translate(text);
    else await Linking.sendIntent("android.intent.action.TRANSLATE", [{ key: "android.intent.extra.TEXT", value: text }]);
    return true;
  } catch {
    return false;
  }
}
