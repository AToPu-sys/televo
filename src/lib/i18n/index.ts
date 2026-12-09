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

export function t(en: string, vars?: Record<string, string | number>): string {
  let text = (current === "ru" ? ru[en] : undefined) ?? en;
  if (vars) for (const k of Object.keys(vars)) text = text.split(`{${k}}`).join(String(vars[k]));
  return text;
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
