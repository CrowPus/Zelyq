# {{projectName}}

A NestJS API in TypeScript, with an example feature, tests and API docs. It uses
your own PostgreSQL when you connect one.

- `GET /health`: 200 while the API answers. It also says whether a database is
  connected, and answers 503 if a connected one does not answer.
- `GET /docs`: the API's documentation (off in production unless `API_DOCS=on`).
- `POST /notes`, `GET /notes`, `GET /notes/:id`: the example feature, kept in
  PostgreSQL. Without a database it answers 503 and says how to connect one.

## Commands

| Command                                               | What it does                                        |
| ----------------------------------------------------- | --------------------------------------------------- |
| `npm run dev`                                         | The API, reloading on change                        |
| `npm run migrate`                                     | Builds, then brings `DATABASE_URL` up to date       |
| `npm run migrate:new -- name`                         | A new SQL migration in `migrations/`                |
| `npm test`                                            | The tests (database tests need `TEST_DATABASE_URL`) |
| `npm run typecheck`, `npm run lint`, `npm run format` | Types, lint, formatting                             |
| `npm run build`, `npm start`                          | Compiles to `dist/`, and runs the built API         |
| `npm run check`                                       | Everything above that checks the code               |

## Connect a database

1. Have a PostgreSQL and a user that may create tables in its database.
2. Set `DATABASE_URL` to it, for example
   `postgresql://user:password@db.example.com:5432/app?sslmode=require`.
   In Zelyq: the Backend panel, "My PostgreSQL database".
3. Run `npm run migrate`.

Every setting is in [.env.example](.env.example). The app reads them from the
environment only; one that is set but wrong stops it at start, naming it.

## Docker

```sh
docker build -t {{projectSlug}} .
docker run --rm -e DATABASE_URL {{projectSlug}} node dist/migrate.js
docker run -d -p 3000:3000 -e DATABASE_URL {{projectSlug}}
```

The image runs as a user that is not root and answers its own health check.
Run `migrate` before a new version takes traffic.
