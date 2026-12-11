"use client";

import { useEffect } from "react";
import { Button } from "@/components/ui/button";

/** A page that failed shows this instead of a blank screen, with a way to try again. */
export default function ErrorPage({
  error,
  reset,
}: {
  error: Error & { digest?: string };
  reset: () => void;
}) {
  useEffect(() => {
    console.error(error);
  }, [error]);
  return (
    <main className="mx-auto flex min-h-dvh max-w-md flex-col items-start justify-center gap-4 px-6">
      <h1 className="text-2xl font-semibold">Something went wrong</h1>
      <p className="text-muted-foreground">
        This page could not be shown. Try again; if it keeps happening, come back a little later.
      </p>
      <Button onClick={reset}>Try again</Button>
    </main>
  );
}
