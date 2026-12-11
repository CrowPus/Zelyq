import { Skeleton } from "@/components/ui/skeleton";

/** Shown at once while a page's data loads on the server; the page replaces it when ready. */
export default function Loading() {
  return (
    <main className="mx-auto grid max-w-2xl gap-4 px-6 py-16" aria-busy="true" aria-live="polite">
      <Skeleton className="h-8 w-1/2" />
      <Skeleton className="h-4 w-full" />
      <Skeleton className="h-4 w-5/6" />
      <Skeleton className="h-40 w-full" />
    </main>
  );
}
