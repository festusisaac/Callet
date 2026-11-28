export function env(name: string, fallback?: string): string {
  const value = Deno.env.get(name) || fallback;
  if (!value) throw new Error(`Missing env var ${name}`);
  return value;
}

export function optionalEnv(name: string): string | undefined {
  return Deno.env.get(name) || undefined;
}
