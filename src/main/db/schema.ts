export interface Migration {
  version: number;
  name: string;
  sql: string;
}

// Numbered SQL files, bundled as text at build time. Kept apart from the
// database driver so the Android build can run the same migrations.
const files = import.meta.glob('./migrations/*.sql', { query: '?raw', import: 'default', eager: true }) as Record<string, string>;

export const MIGRATIONS: Migration[] = Object.entries(files)
  .map(([path, sql]) => {
    const name = path.split('/').pop()!;
    return { version: Number.parseInt(name, 10), name, sql };
  })
  .sort((a, b) => a.version - b.version);
