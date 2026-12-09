// Reactions on a message: the row of emoji in the long-press menu, the chips
// under a message, and the little burst when a new one lands.

import { memo, useEffect, useMemo, useRef } from "react";
import { AccessibilityInfo, Animated, Easing, Pressable, StyleSheet, Text, View } from "react-native";

import { useTheme } from "../hooks/useTheme";
import { REACTIONS, type ReactionSummary } from "../lib/reactions";
import { radius, spacing } from "../theme";

/** The menu row. Each emoji springs in after the one before it; the one you
 * already chose is ringed, and tapping it again takes it back. */
export function ReactionPickerRow({ current, onPick }: { current: string | null; onPick: (emoji: string | null) => void }) {
  const { theme } = useTheme();
  const pop = useRef(REACTIONS.map(() => new Animated.Value(0))).current;
  const rise = useRef(new Animated.Value(0)).current;

  useEffect(() => {
    Animated.timing(rise, { toValue: 1, duration: 180, easing: Easing.out(Easing.cubic), useNativeDriver: true }).start();
    Animated.stagger(
      28,
      pop.map((v) => Animated.spring(v, { toValue: 1, friction: 5, tension: 140, useNativeDriver: true }))
    ).start();
  }, [pop, rise]);

  return (
    <Animated.View
      style={[
        styles.picker,
        {
          backgroundColor: theme.background,
          borderColor: theme.border,
          opacity: rise,
          transform: [{ translateY: rise.interpolate({ inputRange: [0, 1], outputRange: [14, 0] }) }],
        },
      ]}
    >
      {REACTIONS.map((emoji, i) => {
        const chosen = emoji === current;
        return (
          <Pressable
            key={emoji}
            onPress={() => onPick(chosen ? null : emoji)}
            accessibilityRole="button"
            accessibilityState={{ selected: chosen }}
            accessibilityLabel={chosen ? `Remove ${emoji}` : `React with ${emoji}`}
            hitSlop={4}
          >
            <Animated.View
              style={[
                styles.pickerItem,
                chosen && { backgroundColor: theme.surfaceElevated, borderColor: theme.accent, borderWidth: 1.5 },
                { opacity: pop[i], transform: [{ scale: pop[i].interpolate({ inputRange: [0, 1], outputRange: [0.2, 1] }) }] },
              ]}
            >
              <Text style={styles.pickerEmoji}>{emoji}</Text>
            </Animated.View>
          </Pressable>
        );
      })}
    </Animated.View>
  );
}

/** One chip: "❤️ 3". Springs when its count changes. */
function Chip({ item, ownBubble, onPress }: { item: ReactionSummary; ownBubble: boolean; onPress: () => void }) {
  const { theme } = useTheme();
  const scale = useRef(new Animated.Value(0.4)).current;
  const first = useRef(true);
  useEffect(() => {
    if (first.current) {
      first.current = false;
      Animated.spring(scale, { toValue: 1, friction: 5, tension: 160, useNativeDriver: true }).start();
      return;
    }
    scale.setValue(1.35);
    Animated.spring(scale, { toValue: 1, friction: 4, tension: 180, useNativeDriver: true }).start();
  }, [item.count, item.mine, scale]);

  const base = ownBubble ? "rgba(255,255,255,0.22)" : theme.surfaceElevated;
  return (
    <Pressable onPress={onPress} accessibilityRole="button" accessibilityLabel={`${item.emoji} ${item.count}`} hitSlop={4}>
      <Animated.View
        style={[
          styles.chip,
          { backgroundColor: base, transform: [{ scale }] },
          item.mine && { borderColor: ownBubble ? "#FFFFFF" : theme.accent, borderWidth: 1.5 },
        ]}
      >
        <Text style={styles.chipEmoji}>{item.emoji}</Text>
        {item.count > 1 ? (
          <Text style={[styles.chipCount, { color: ownBubble ? "#FFFFFF" : theme.text }]}>{item.count}</Text>
        ) : null}
      </Animated.View>
    </Pressable>
  );
}

export const ReactionChips = memo(function ReactionChips({
  items,
  ownBubble,
  onToggle,
}: {
  items: ReactionSummary[];
  ownBubble: boolean;
  onToggle: (emoji: string, mine: boolean) => void;
}) {
  if (items.length === 0) return null;
  return (
    <View style={styles.chips}>
      {items.map((item) => (
        <Chip key={item.emoji} item={item} ownBubble={ownBubble} onPress={() => onToggle(item.emoji, item.mine)} />
      ))}
    </View>
  );
});

const BURST = 5;

/** A few of the emoji drift up from the message and fade. Fires when `signal`
 * changes to a new non-null value (a reaction was added), never on first
 * render, so scrolling back through a chat stays quiet. */
export function ReactionBurst({ signal }: { signal: { emoji: string; n: number } | null }) {
  const particles = useRef(Array.from({ length: BURST }, () => new Animated.Value(0))).current;
  const shown = useRef<{ emoji: string; n: number } | null>(null);
  const reduced = useRef(false);

  useEffect(() => {
    void AccessibilityInfo.isReduceMotionEnabled().then((v) => (reduced.current = v));
  }, []);

  const layout = useMemo(
    () => Array.from({ length: BURST }, (_, i) => ({ dx: (i - (BURST - 1) / 2) * 16 + ((i * 7) % 5) - 2, rise: 46 + ((i * 13) % 30), size: 16 + ((i * 5) % 8) })),
    []
  );

  useEffect(() => {
    if (!signal || signal === shown.current || reduced.current) return;
    shown.current = signal;
    particles.forEach((v) => v.setValue(0));
    Animated.stagger(
      55,
      particles.map((v) => Animated.timing(v, { toValue: 1, duration: 900, easing: Easing.out(Easing.cubic), useNativeDriver: true }))
    ).start();
  }, [signal, particles]);

  if (!signal) return null;
  return (
    <View pointerEvents="none" style={styles.burst}>
      {particles.map((v, i) => (
        <Animated.Text
          key={i}
          style={[
            styles.burstEmoji,
            {
              fontSize: layout[i].size,
              opacity: v.interpolate({ inputRange: [0, 0.15, 0.7, 1], outputRange: [0, 1, 1, 0] }),
              transform: [
                { translateX: v.interpolate({ inputRange: [0, 1], outputRange: [0, layout[i].dx] }) },
                { translateY: v.interpolate({ inputRange: [0, 1], outputRange: [0, -layout[i].rise] }) },
                { scale: v.interpolate({ inputRange: [0, 0.25, 1], outputRange: [0.3, 1.25, 0.9] }) },
              ],
            },
          ]}
        >
          {signal.emoji}
        </Animated.Text>
      ))}
    </View>
  );
}

const styles = StyleSheet.create({
  picker: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    alignSelf: "center",
    marginHorizontal: spacing.md,
    marginTop: spacing.xs,
    marginBottom: spacing.sm,
    paddingHorizontal: 6,
    paddingVertical: 6,
    borderRadius: 30,
    borderWidth: StyleSheet.hairlineWidth,
  },
  pickerItem: { width: 40, height: 40, borderRadius: 20, alignItems: "center", justifyContent: "center" },
  pickerEmoji: { fontSize: 25 },
  chips: { flexDirection: "row", flexWrap: "wrap", gap: 5, marginTop: 6 },
  chip: { flexDirection: "row", alignItems: "center", gap: 4, paddingHorizontal: 8, paddingVertical: 3, borderRadius: radius.lg },
  chipEmoji: { fontSize: 14 },
  chipCount: { fontSize: 12, fontWeight: "600" },
  burst: { position: "absolute", left: 0, right: 0, bottom: 10, height: 0, alignItems: "center", justifyContent: "center" },
  burstEmoji: { position: "absolute" },
});
