export default function Home() {
  return (
    <main className="min-h-dvh bg-background text-foreground">
      <div className="mx-auto flex min-h-dvh max-w-2xl flex-col justify-center gap-6 px-6 py-16">
        <p className="text-sm font-medium text-muted-foreground">{{projectName}}</p>
        <h1 className="text-4xl font-semibold tracking-tight sm:text-5xl">
          Your app starts here.
        </h1>
        <p className="text-lg leading-relaxed text-muted-foreground">
          Describe what you want in the chat panel and the agent will build it. Everything in this
          project is an ordinary file you can read and edit yourself.
        </p>
        <div className="rounded-lg border p-4 text-sm text-muted-foreground">src/app/page.tsx</div>
      </div>
    </main>
  );
}
