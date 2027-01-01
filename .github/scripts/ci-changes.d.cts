interface WorkspacePackage {
  readonly name: string;
  readonly dir: string;
  readonly hasTest: boolean;
  readonly deps: ReadonlyArray<string>;
}

export function readWorkspace(): Array<WorkspacePackage>;

/** Every `*.tla.ts` model, repository-relative and sorted. */
export function listModels(dir?: string): Array<string>;

/** The models (every one by default) and the files they load through relative imports. */
export function modelInputs(dir?: string, models?: ReadonlyArray<string>): Set<string>;

export function decide(
  files: ReadonlyArray<string> | null,
  packages: ReadonlyArray<WorkspacePackage>,
  full: boolean,
  models?: ReadonlySet<string>,
): {
  affected: Array<string>;
  outputs: {
    build: boolean;
    desktop_launch: boolean;
    test: boolean;
    test_packages: string;
    test_web: boolean;
    test_server: boolean;
    rust: boolean;
    release_smoke: boolean;
    ghostty: boolean;
    mobile_native: boolean;
  };
};
