import { createSessionCookie, sessionCookieHeader } from "../../../../lib/session";

export const dynamic = "force-dynamic";

export async function POST(): Promise<Response> {
  if (process.env.NODE_ENV === "production") {
    return Response.json({ error: "Development sign-in is disabled." }, { status: 404 });
  }
  const session = await createSessionCookie("demo-user");
  return new Response(null, {
    status: 303,
    headers: {
      Location: "/",
      "Set-Cookie": sessionCookieHeader(session),
      "Cache-Control": "no-store",
    },
  });
}

export async function GET(): Promise<Response> {
  return POST();
}
