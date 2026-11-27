import { mkdir } from "node:fs/promises";
import { resolve } from "node:path";

export async function evaluationDirectory(run = process.env.ROMAN_EVAL_RUN) {
  if (run !== undefined && !/^[a-z0-9][a-z0-9_-]{0,79}$/i.test(run)) {
    throw new Error("ROMAN_EVAL_RUN must be a run label of 1 to 80 letters, digits, hyphens or underscores.");
  }
  const directory = run ? resolve(".agents", "evals", run) : resolve(".agents");
  await mkdir(directory, { recursive: true });
  return directory;
}
