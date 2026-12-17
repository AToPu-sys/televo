// Interface language. English text is the key: t("Create account") returns the
// Russian line when Russian is on and the English one otherwise (or when a
// line has not been translated yet), so a screen can be translated one string
// at a time without breaking anything else. Placeholders are {name}.
//
// The language is the device's, until the person picks one (the "Continue in
// Russian" button on the welcome screen, later Settings); that choice is kept.

import AsyncStorage from "@react-native-async-storage/async-storage";
import { useSyncExternalStore } from "react";
import { NativeModules, Platform } from "react-native";

import { ru } from "./ru";

export type Language = "en" | "ru";

const STORAGE_KEY = "televo.language";

function deviceLanguage(): Language {
  let tag = "";
  try {
    if (Platform.OS === "ios") {
      const settings = NativeModules.SettingsManager?.settings;
      tag = settings?.AppleLanguages?.[0] ?? settings?.AppleLocale ?? "";
    } else if (Platform.OS === "android") {
      tag = NativeModules.I18nManager?.localeIdentifier ?? "";
    }
    if (!tag) tag = Intl.DateTimeFormat().resolvedOptions().locale;
  } catch {
    // fall back to English
  }
  return /^ru/i.test(tag) ? "ru" : "en";
}

let current: Language = deviceLanguage();
let chosen = false;
const listeners = new Set<() => void>();

function emit() {
  listeners.forEach((l) => l());
}

/** Reads the saved choice. Called once at startup; until it resolves the
 * device language is used. */
export async function loadLanguage(): Promise<void> {
  try {
    const saved = await AsyncStorage.getItem(STORAGE_KEY);
    if (saved === "en" || saved === "ru") {
      chosen = true;
      if (saved !== current) {
        current = saved;
        emit();
      }
    }
  } catch {
    // keep the device language
  }
}

export function getLanguage(): Language {
  return current;
}

/** True once the person has picked a language themselves. */
export function hasChosenLanguage(): boolean {
  return chosen;
}

export function setLanguage(next: Language): void {
  chosen = true;
  if (next !== current) {
    current = next;
    emit();
  }
  AsyncStorage.setItem(STORAGE_KEY, next).catch(() => {});
}

/** Locale for toLocale*String so dates follow the app language. */
export function dateLocale(): string | undefined {
  return current === "ru" ? "ru-RU" : undefined;
}

export function t(en: string, vars?: Record<string, string | number>): string {
  let text = (current === "ru" ? ru[en] : undefined) ?? en;
  if (vars) for (const k of Object.keys(vars)) text = text.split(`{${k}}`).join(String(vars[k]));
  return text;
}

/** "3 members" / "3 участника": the English one/many pair, or the three Russian forms. */
export function plural(n: number, one: string, many: string, ruForms: [string, string, string]): string {
  if (current !== "ru") return `${n} ${n === 1 ? one : many}`;
  const m10 = n % 10;
  const m100 = n % 100;
  const form = m10 === 1 && m100 !== 11 ? ruForms[0] : m10 >= 2 && m10 <= 4 && (m100 < 12 || m100 > 14) ? ruForms[1] : ruForms[2];
  return `${n} ${form}`;
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** Re-renders the component when the language changes. Returns the language. */
export function useLanguage(): Language {
  return useSyncExternalStore(subscribe, getLanguage, getLanguage);
}
