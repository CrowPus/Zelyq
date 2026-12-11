/**
 * GET /api/health: answers while the app is up. Zelyq's deploys and uptime checks ask it; it
 * never touches a database, so a slow one does not make the app look down.
 */
export const dynamic = "force-dynamic";

export function GET() {
  return Response.json({ status: "ok", time: new Date().toISOString() });
}
