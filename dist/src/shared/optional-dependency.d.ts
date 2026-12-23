/** A feature was used without the packages only it needs; they are optional peers in package.json. */
export declare class MissingDependencyError extends Error {
    readonly feature: string;
    readonly packages: readonly string[];
    readonly code = "missing_dependency";
    constructor(feature: string, packages: readonly string[], cause: unknown);
}
/** Runs a dynamic import on first use; a package that is not installed becomes a MissingDependencyError. */
export declare function loadOptional<T>(feature: string, packages: readonly string[], load: () => Promise<T>): Promise<T>;
//# sourceMappingURL=optional-dependency.d.ts.map