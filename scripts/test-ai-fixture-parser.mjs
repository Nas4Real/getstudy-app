import { strict as assert } from "node:assert";
import { execFileSync } from "node:child_process";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { parseFixture } from "./ai-fixture-parser.mjs";

const fixture = fileURLToPath(new URL("../workers/course_text/fixture.py", import.meta.url));
const pdf = execFileSync("python", ["-I", "-B", fixture], {
  timeout: 10_000, windowsHide: true, maxBuffer: 65536,
});

test("only the exact authorized bytes can reach the local worker", async () => {
  const changed = Buffer.from(pdf);
  changed[changed.length >> 1] ^= 1;
  for (const value of [null, pdf.toString(), Buffer.alloc(0), Buffer.alloc(5_242_881), changed]) {
    await assert.rejects(parseFixture(value), { message: "fixture_not_authorized" });
  }
});

test("the restricted worker reads an immutable snapshot with exact French page spans", async () => {
  const input = Buffer.from(pdf);
  const pending = parseFixture(input);
  input.fill(0);
  const texts = [
    "Exercice 12\nLa photosynthèse transforme la lumière en énergie chimique.\n",
    "Exercice 12a\nLa dérivée mesure le taux de variation instantané.\n",
    "Exercice 12.1\nLa gravitation attire les corps massifs.\n",
    "Exercice 12.10\nLa résistance électrique limite le courant.\n",
  ];
  assert.deepEqual(await pending, {
    parser: "pypdf-6.5.0-native-v1",
    sha256: "f6a532ac164de42ae1252ae353db4544d929a51c90846801d2773380830646b4",
    pages: texts.map((text, index) => ({ page: index + 1, label: null, quality: "native", text })),
  });
});
