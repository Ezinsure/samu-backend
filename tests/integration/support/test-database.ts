const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

/**
 * Integration tests wipe every table, so refuse anything that is not clearly
 * a disposable local database. This is what keeps them away from Neon.
 */
export function assertDisposableDatabase(
  url: string | undefined,
): asserts url is string {
  if (!url) throw new Error("Integration tests need a DATABASE_URL");

  const { hostname, pathname } = new URL(url);
  const database = pathname.slice(1);
  if (!LOCAL_HOSTS.has(hostname) || !database.endsWith("_test")) {
    // The URL holds a password, so report only the host and database name.
    throw new Error(
      `Refusing to run integration tests against "${database}" on "${hostname}". ` +
        'Use a local database whose name ends in "_test".',
    );
  }
}
