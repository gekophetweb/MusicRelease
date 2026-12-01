"use client";

import { useActionState } from "react";
import { syncUserNow, type SyncUserState } from "./actions";

export function SyncUserButton({ userId }: { userId: string }) {
  const [state, action, pending] = useActionState<SyncUserState, FormData>(syncUserNow, {});
  return (
    <form action={action} className="space-y-1">
      <input type="hidden" name="userId" value={userId} />
      <button
        type="submit"
        disabled={pending}
        className="rounded-md px-3 py-1.5 text-sm font-medium underline-offset-4 hover:underline disabled:opacity-50"
      >
        {pending ? "Syncing…" : "Sync now"}
      </button>
      {(state.message || state.error) && (
        <p role={state.error ? "alert" : "status"} className={`text-sm ${state.error ? "text-danger" : "text-muted"}`}>
          {state.error ?? state.message}
        </p>
      )}
    </form>
  );
}
