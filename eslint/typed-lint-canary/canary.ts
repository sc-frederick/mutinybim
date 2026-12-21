// Every rule in .oxlintrc.json must report something here, or typed-lint.mjs
// rejects the run. These mistakes are deliberate. Don't fix them.
declare const untyped: ReturnType<typeof JSON.parse>;
declare function takesText(text: string): void;

export const assigned: string = untyped; // no-unsafe-assignment
export const member = String(untyped.name); // no-unsafe-member-access
untyped(); // no-unsafe-call
takesText(untyped); // no-unsafe-argument
export const returned = (): string => untyped; // no-unsafe-return
