# {{projectName}}

A NestJS API with its own PostgreSQL, migrations, background jobs and tests.

- `GET /health`: 200 when the API and its database answer.
- `GET /docs`: the API's documentation.
- `POST /notes`, `GET /notes`, `GET /notes/:id`: the example feature. Saving a
  note queues a `note.created` job in the same transaction; the worker marks the
  note processed.

## Commands

| Command                                               | What it does                                    |
| ----------------------------------------------------- | ----------------------------------------------- |
| `npm run dev`                                         | The API and the job worker, reloading on change |
| `npm run db:migrate`                                  | Builds, then brings the database up to date     |
| `npm run db:new -- name`                              | A new SQL migration in `migrations/`            |
| `npm test`                                            | The tests, on the test database                 |
| `npm run typecheck`, `npm run lint`, `npm run format` | Types, lint, formatting                         |
| `npm run build`                                       | Compiles to `dist/`                             |
| `npm start`, `npm run worker`                         | The built API, and the built worker on its own  |
| `npm run check`                                       | Everything Zelyq checks                         |

## Settings

Every setting is in [.env.example](.env.example). The app reads them from the
environment only, and refuses to start, naming each one that is missing. In
Zelyq they are set for you, and secrets come from Vault.

## Three database users

| User           | Variable               | May                                                    |
| -------------- | ---------------------- | ------------------------------------------------------ |
| Migration user | `DATABASE_MIGRATE_URL` | Own and change tables. Only `npm run migrate` uses it. |
| App user       | `DATABASE_URL`         | Read and write rows, add jobs. Never change a table.   |
| Jobs user      | `JOBS_DATABASE_URL`    | Work the job queue. Cannot see the app's tables.       |

`migrate` creates and upgrades the app's tables and the queue's, and sets what
each user may do. Nothing changes a table while the app runs.

## Outside Zelyq

On Node 24 with a PostgreSQL 18:

1. Create the three users and the databases `app` and `app_test`, owned by the
   migration user. The other two users get `CONNECT` on both databases, and the
   app user also gets `USAGE` on schema `public`.
2. Set the variables in `.env.example` in your environment.
3. `npm ci`, `npm run db:migrate`, then `npm run dev`.

With Docker:

```sh
docker build -t {{projectSlug}} .
docker run --rm -e DATABASE_MIGRATE_URL -e DATABASE_URL -e JOBS_DATABASE_URL {{projectSlug}} node dist/migrate.js
docker run -d -p 3000:3000 -e DATABASE_URL {{projectSlug}}
docker run -d -e DATABASE_URL -e JOBS_DATABASE_URL {{projectSlug}} node dist/worker.js
```

The image runs as a user that is not root and answers its own health check.
Run `migrate` before a new version takes traffic.
