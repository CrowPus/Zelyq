---
name: nextjs
description: Build and change a Next.js 16 app (App Router, React Server Components, Server Actions, Tailwind v4, shadcn/ui). Use for any project on the "Next.js" stack — pages, layouts, data, forms, API routes, SEO, auth guards. Every pattern here compiles on the project's own Next.js version.
---

# Next.js 16 — how this project works

Files under `src/app` are the app's routes. Everything is a **Server Component** unless the file
starts with `"use client"`. Build it the way Next.js is meant to be used and the app is fast,
indexable and secure by default; write it like a single-page React app and it is none of those.

## Routes — the file names are the API

| File | What it is |
|---|---|
| `page.tsx` | The page at that folder's address. `src/app/pricing/page.tsx` → `/pricing` |
| `layout.tsx` | Wraps every page below it and stays mounted between them (nav, sidebars) |
| `loading.tsx` | Shown at once while the page's data loads (already there at the root) |
| `error.tsx` | Shown when the page throws; must be `"use client"` (already there at the root) |
| `not-found.tsx` | Shown by `notFound()` and unknown addresses |
| `route.ts` | An API endpoint: `export async function GET(request: Request)` / `POST` … |
| `[slug]/` · `[...slug]/` | A dynamic segment · a catch-all |
| `(group)/` | A folder that groups routes (and can give them a layout) without being in the address |
| `opengraph-image.tsx` | The picture shown when that page is shared |
| `src/proxy.ts` | Runs before matching requests (redirects, auth guards). Was `middleware.ts` before Next 16 — never create `middleware.ts`. |

There is no `pages/` folder, no `getServerSideProps`/`getStaticProps`, and no `next/router`: use
`next/navigation` (`useRouter`, `usePathname`, `useSearchParams`, `redirect`, `notFound`).

## Server and client components — MUST

- Pages and layouts stay Server Components. They can be `async` and read data directly.
- Add `"use client"` only to the **smallest** component that needs state, effects, event handlers
  or browser APIs (`window`, `localStorage`). Put it in its own file and import it into the
  server page. Never put `"use client"` on a page or layout to "make it work".
- Props from a server component to a client one must be plain data (no functions, no classes,
  no Dates you then call methods on). Pass Server Actions as props when a client needs to call one.
- Secrets and database clients only in server code. Only `NEXT_PUBLIC_*` variables reach the
  browser; anything else read in a client component is `undefined`.

## Dynamic routes — `params` is a Promise

```tsx
// src/app/blog/[slug]/page.tsx
import type { Metadata } from "next";
import { notFound } from "next/navigation";

export async function generateMetadata({ params }: PageProps<"/blog/[slug]">): Promise<Metadata> {
  const { slug } = await params;
  const post = await getPost(slug);
  return { title: post?.title ?? "Not found" };
}

export default async function PostPage({ params }: PageProps<"/blog/[slug]">) {
  const { slug } = await params;
  const post = await getPost(slug);
  if (!post) notFound();
  return <article>…</article>;
}
```

`PageProps<"/route">`, `LayoutProps<"/route">` and `RouteContext<"/route">` are global types
Next generates from the routes; `searchParams` is a Promise too. In a route handler:
`export async function GET(_req: Request, ctx: RouteContext<"/api/posts/[id]">) { const { id } = await ctx.params; }`.

## Data

- Read data in the server component that needs it, with `await`: a database query, `fetch`, a
  file. No `useEffect` + `fetch` for what the page shows when it opens.
- Load independent things in parallel: `const [a, b] = await Promise.all([…])`.
- A page with no request data is built once (static). Reading `cookies()`, `headers()` or
  `searchParams` makes it render per request. For data that changes now and then:
  `export const revalidate = 60` in the page.
- Slow parts go behind `<Suspense fallback={<Skeleton …/>}>` so the rest shows first.

## Forms and changes — Server Actions

Every change (create, update, delete, sign-up) is a Server Action, validated with Zod on the
server. `src/lib/forms.ts` has `parseForm` and `FormState` for exactly this.

```ts
// src/app/signup/actions.ts
"use server";
import { revalidatePath } from "next/cache";
import { z } from "zod";
import { type FormState, parseForm } from "@/lib/forms";

const schema = z.object({ email: z.email("Enter an email address.") });

export async function signup(_prev: FormState, formData: FormData): Promise<FormState> {
  const parsed = parseForm(schema, formData);
  if (!parsed.ok) return parsed;
  // save parsed.data
  revalidatePath("/");
  return { ok: true, data: undefined, message: "You're on the list." };
}
```

```tsx
// src/app/signup/signup-form.tsx
"use client";
import { useActionState } from "react";
import { signup } from "./actions";

export function SignupForm() {
  const [state, action, pending] = useActionState(signup, null);
  const errors = state && !state.ok ? state.fieldErrors : undefined;
  return <form action={action}>{/* Field, Input, errors?.email, <Button disabled={pending}> */}</form>;
}
```

An action is a public endpoint: check who is calling (the session) and what they may change,
inside the action, every time. After a change, `revalidatePath` or `redirect`. For a big
client-side form, React Hook Form with `zodResolver` (both installed), still submitting to an
action. Then `toast.success(…)` from `sonner` for the confirmation.

## The design system

The same as every Zelyq app: tokens in `src/app/globals.css` (colour roles, radius, Inter),
shadcn/ui in `src/components/ui/` — accordion, alert, aspect-ratio, avatar, badge, breadcrumb,
button, button-group, card, checkbox, collapsible, dialog, dropdown-menu, empty, field,
hover-card, input, input-group, item, kbd, label, navigation-menu, pagination, popover,
progress, radio-group, scroll-area, select, separator, sheet, sidebar, skeleton, sonner,
spinner, switch, table, tabs, textarea, toggle, toggle-group, tooltip. Use the roles
(`bg-primary`, `text-muted-foreground`), never raw colours. More: `npx shadcn@latest add <name>`,
then make sure its `cn` import is `@/lib/utils`. Dashboards and admin apps start from `sidebar`.
Light and dark come from next-themes; `src/components/theme-toggle.tsx` is ready when asked.

## SEO and sharing — part of every page

- Every page exports `metadata` (or `generateMetadata`) with a `title` and `description`; the
  layout adds "· App name" and the social defaults from `src/config/site.ts`.
- Put the app's real name and description in `src/config/site.ts` early.
- New public pages go in `src/app/sitemap.ts`. A page worth sharing can have its own
  `opengraph-image.tsx`.
- One `<h1>` per page, real headings in order, `alt` on images, links as `<Link>`.

## Images, links, fonts

- `next/image` for pictures: `width` and `height`, or `fill` with `sizes` inside a sized box.
  Other sites' pictures need their host in `next.config.ts` `images.remotePatterns`.
- `next/link` for every internal link. Routes are typed (`typedRoutes`): a link to a page that
  does not exist fails the build — good. A computed address: `href={url as Route}` with
  `import type { Route } from "next"`.
- Fonts come from `@fontsource-variable/*` packages imported in `globals.css`. Not
  `next/font/google`: it downloads at build time, and builds may have no internet.

## Auth guards

Check the session in the page or action that needs it (`redirect("/sign-in")`). `src/proxy.ts`
can send whole sections (`matcher: ["/dashboard/:path*"]`) to sign-in early, but it is a first
filter, never the only check.

## Checking your work

- `npm run typecheck` (it generates the route types first), `npm test` (Vitest, for `src/lib`),
  `npm run build` before saying something is done: it catches what the dev server forgives.
- `/api/health` answers while the app is up; deploys use it. Keep it.
- In the preview, an edit to a server file reloads the page; an edit to a client component
  updates in place.

## Never

- `"use client"` on a page or layout; `useEffect` to load a page's data.
- `middleware.ts` (it is `proxy.ts`), `pages/`, `next/router`, `getServerSideProps`.
- Secrets in client components or in `NEXT_PUBLIC_*`.
- `<img>` for content images, `<a href>` for internal links.
- `X-Frame-Options` or `frame-ancestors` headers: Zelyq shows the preview in a frame.
