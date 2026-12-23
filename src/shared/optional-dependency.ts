const NOT_FOUND = new Set(['ERR_MODULE_NOT_FOUND', 'MODULE_NOT_FOUND'])

/** A feature was used without the packages only it needs; they are optional peers in package.json. */
export class MissingDependencyError extends Error {
  readonly code = 'missing_dependency'

  constructor(
    readonly feature: string,
    readonly packages: readonly string[],
    cause: unknown,
  ) {
    super(`${feature} needs packages that are not installed. Install them with: bun add ${packages.join(' ')}`, {
      cause,
    })
    this.name = 'MissingDependencyError'
  }
}

/** Runs a dynamic import on first use; a package that is not installed becomes a MissingDependencyError. */
export async function loadOptional<T>(
  feature: string,
  packages: readonly string[],
  load: () => Promise<T>,
): Promise<T> {
  try {
    return await load()
  } catch (error) {
    // Bun rejects with a ResolveMessage, which is not an Error, so only the code is reliable.
    const code = typeof error === 'object' && error !== null && 'code' in error ? error.code : undefined
    if (typeof code === 'string' && NOT_FOUND.has(code)) throw new MissingDependencyError(feature, packages, error)
    throw error
  }
}
