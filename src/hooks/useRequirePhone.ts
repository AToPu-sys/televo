import { useRouter } from "expo-router";
import { useEffect, useRef } from "react";

import { supabase } from "../lib/supabase";

/** Once per launch, on the first screen after sign-in: ask an account without
 * a phone number to add one. */
export function useRequirePhone(userId: string | undefined, ready: boolean) {
  const router = useRouter();
  const checked = useRef<string | null>(null);

  useEffect(() => {
    if (!ready || !userId || checked.current === userId) return;
    checked.current = userId;
    void supabase.rpc("get_my_phone").then(({ data, error }) => {
      if (!error && !data) router.push("/add-phone" as never);
    });
  }, [ready, userId, router]);
}
