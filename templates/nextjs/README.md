# {{projectName}}

Built with Zelyq. Next.js 16 (App Router), React 19, TypeScript, Tailwind CSS v4 and shadcn/ui.

```bash
npm install
npm run dev        # http://localhost:3000
npm run typecheck  # route types, then TypeScript
npm test           # unit tests (Vitest)
npm run build && npm start
```

The Zelyq preview runs the dev server for you and gives it its port.

- `src/app` — the routes: each `page.tsx` is a page, `route.ts` an API endpoint.
- `src/components/ui` — the design system's components; `src/app/globals.css` — its tokens.
- `src/config/site.ts` — the app's name, description and address, used for SEO and sharing.
- `/api/health` — answers while the app is up.

Copy `.env.example` to `.env.local` for local settings.
