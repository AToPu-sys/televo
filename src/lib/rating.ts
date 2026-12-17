import AsyncStorage from "@react-native-async-storage/async-storage";
import * as StoreReview from "expo-store-review";
import { Platform } from "react-native";

// The App Store's own rating sheet, asked only after Televo has proved useful.
// iOS decides whether it actually appears (at most three times a year).
const ASKED_KEY = "televo.rating.asked-at";
const DAYS_KEY = "televo.rating.days";
const AGAIN_AFTER_MS = 120 * 24 * 60 * 60 * 1000;
const DAYS_OF_USE = 5;

async function ask(): Promise<void> {
  // Android is installed from an APK, not a store, so there is nothing to rate.
  if (Platform.OS !== "ios") return;
  const askedAt = Number(await AsyncStorage.getItem(ASKED_KEY).catch(() => null));
  if (askedAt && Date.now() - askedAt < AGAIN_AFTER_MS) return;
  if (!(await StoreReview.isAvailableAsync())) return;
  await AsyncStorage.setItem(ASKED_KEY, String(Date.now())).catch(() => {});
  await StoreReview.requestReview();
}

/** A call that lasted at least a minute went well. */
export function noteFinishedCall(seconds: number): void {
  if (seconds >= 60) setTimeout(() => void ask().catch(() => {}), 1500);
}

/** Counts separate days the chat list was opened. */
export async function noteDayOfUse(): Promise<void> {
  if (Platform.OS !== "ios") return;
  const today = new Date().toISOString().slice(0, 10);
  const saved = JSON.parse((await AsyncStorage.getItem(DAYS_KEY).catch(() => null)) ?? "[]") as string[];
  if (!saved.includes(today)) {
    saved.push(today);
    await AsyncStorage.setItem(DAYS_KEY, JSON.stringify(saved.slice(-DAYS_OF_USE))).catch(() => {});
  }
  if (saved.length >= DAYS_OF_USE) await ask();
}
