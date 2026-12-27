import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_DISCIPLINE_SANDBOX_PROFILES,
  computeBrierScore,
  evaluateSkillLearningObservations,
  sanitizeDisciplineSandboxOutput,
  validateDisciplineSandboxRequest,
} from '../src/lib/ai/learning-and-sandbox.ts';

test('F50: learning observations separate self-report/hints from unaided/transfer, preserve manual 0/35/70/100 mastery, and keep BKT opt-in', () => {
  const events = [
    // Self-report and assisted hints MUST NOT raise calibrated mastery
    {
      eventId: 'e1',
      ownerId: 'owner-1',
      skillId: 'fourier',
      kind: 'self_report',
      correct: true,
      observedAtUtc: '2026-12-10T10:00:00Z',
    },
    {
      eventId: 'e2',
      ownerId: 'owner-1',
      skillId: 'fourier',
      kind: 'assisted_hint',
      correct: true,
      observedAtUtc: '2026-12-11T10:00:00Z',
    },
    // Foreign owner event MUST be ignored
    {
      eventId: 'e-foreign',
      ownerId: 'owner-2',
      skillId: 'fourier',
      kind: 'unaided_attempt',
      correct: false,
      observedAtUtc: '2026-12-11T11:00:00Z',
    },
  ];

  const noAssessed = evaluateSkillLearningObservations({
    ownerId: 'owner-1',
    skillId: 'fourier',
    manualMastery: 35,
    events,
    bktEnabled: true,
  });
  assert.equal(noAssessed.manualMasteryPreserved, 35);
  assert.equal(noAssessed.permanentAbilityLabel, null);
  assert.equal(noAssessed.learningStyleLabel, null);
  assert.equal(noAssessed.selfReportCount, 1);
  assert.equal(noAssessed.assistedHintCount, 1);
  assert.equal(noAssessed.transparentUnaidedRate, null);
  assert.equal(noAssessed.bktMasteryProbability, null);
  assert.equal(noAssessed.uncertaintyBand, 'no_assessed_evidence');

  const withAssessed = [
    ...events,
    {
      eventId: 'e3',
      ownerId: 'owner-1',
      skillId: 'fourier',
      kind: 'unaided_attempt',
      correct: true,
      observedAtUtc: '2026-12-12T10:00:00Z',
    },
    {
      eventId: 'e4',
      ownerId: 'owner-1',
      skillId: 'fourier',
      kind: 'unaided_attempt',
      correct: false,
      observedAtUtc: '2026-12-13T10:00:00Z',
    },
    {
      eventId: 'e5',
      ownerId: 'owner-1',
      skillId: 'fourier',
      kind: 'delayed_transfer',
      correct: true,
      observedAtUtc: '2026-12-16T10:00:00Z',
    },
  ];

  // BKT disabled by default
  const transparent = evaluateSkillLearningObservations({
    ownerId: 'owner-1',
    skillId: 'fourier',
    manualMastery: 70,
    events: withAssessed,
    bktEnabled: false,
  });
  assert.equal(transparent.manualMasteryPreserved, 70);
  assert.equal(transparent.uncertaintyBand, 'calibrated');
  assert.equal(transparent.transparentUnaidedRate, 0.6667);
  assert.equal(transparent.bktMasteryProbability, null);

  // BKT enabled computes bounded probability in (0, 1)
  const bkt = evaluateSkillLearningObservations({
    ownerId: 'owner-1',
    skillId: 'fourier',
    manualMastery: 70,
    events: withAssessed,
    bktEnabled: true,
  });
  assert.ok(bkt.bktMasteryProbability !== null && bkt.bktMasteryProbability > 0 && bkt.bktMasteryProbability < 1);

  assert.equal(
    computeBrierScore([
      { predictedProb: 0.8, actualOutcome: 1 },
      { predictedProb: 0.2, actualOutcome: 0 },
    ]),
    0.04,
  );
  assert.throws(() => computeBrierScore([{ predictedProb: Number.NaN, actualOutcome: 1 }]));
});

test('F53: discipline sandboxes default unqualified, forbid app-server/network/shell/dangerous syscalls, and sanitize output', () => {
  // All 5 disciplines start unqualified by default
  for (const profile of Object.values(DEFAULT_DISCIPLINE_SANDBOX_PROFILES)) {
    assert.equal(profile.qualified, false);
  }

  const unqualified = validateDisciplineSandboxRequest({
    disciplineId: 'c17_compile_test',
    sourceCode: '#include <stdio.h>\nint main(void) { printf("42\\n"); return 0; }',
    requestedCpuMs: 500,
    requestedWallMs: 1000,
    requestedMemoryMb: 64,
  });
  assert.equal(unqualified.admitted, false);
  assert.equal(unqualified.reasonCode, 'unknown_or_unqualified_discipline');

  const qualifiedProfiles = {
    ...DEFAULT_DISCIPLINE_SANDBOX_PROFILES,
    c17_compile_test: { ...DEFAULT_DISCIPLINE_SANDBOX_PROFILES.c17_compile_test, qualified: true },
  };

  // Safe C17 snippet admitted under isolated sandbox contract
  // Requirement change (Security v2 #7 / Decision #1): unrestricted C17/ngspice/Python execution
  // is server-frozen qualified=false and CANNOT be unlocked by caller-supplied qualifiedProfiles.
  const frozenC17 = validateDisciplineSandboxRequest(
    {
      disciplineId: 'c17_compile_test',
      sourceCode: '#include <stdio.h>\nint main(void) { printf("42\\n"); return 0; }',
      requestedCpuMs: 500,
      requestedWallMs: 1000,
      requestedMemoryMb: 64,
    },
    qualifiedProfiles,
  );
  assert.equal(frozenC17.admitted, false);
  assert.equal(frozenC17.reasonCode, 'unknown_or_unqualified_discipline');
  assert.equal(frozenC17.executedInAppServer, false);
  assert.equal(frozenC17.networkDisabled, true);
  assert.equal(frozenC17.readOnlyRootFs, true);
  assert.equal(frozenC17.secretsStripped, true);

  // App server, network, generic shell, and unrestricted C17 ALL rejected
  assert.equal(
    validateDisciplineSandboxRequest(
      {
        disciplineId: 'c17_compile_test',
        sourceCode: 'int main(void){return 0;}',
        requestedCpuMs: 500,
        requestedWallMs: 1000,
        requestedMemoryMb: 64,
        runInAppServer: true,
      },
      qualifiedProfiles,
    ).reasonCode,
    'app_server_execution_forbidden',
  );
  assert.equal(
    validateDisciplineSandboxRequest(
      {
        disciplineId: 'c17_compile_test',
        sourceCode: 'int main(void){return 0;}',
        requestedCpuMs: 500,
        requestedWallMs: 1000,
        requestedMemoryMb: 64,
        allowNetwork: true,
      },
      qualifiedProfiles,
    ).reasonCode,
    'network_access_forbidden',
  );
  assert.equal(
    validateDisciplineSandboxRequest(
      {
        disciplineId: 'c17_compile_test',
        sourceCode: 'int main(void){return 0;}',
        requestedCpuMs: 500,
        requestedWallMs: 1000,
        requestedMemoryMb: 64,
        genericShellCommand: 'ls -la',
      },
      qualifiedProfiles,
    ).reasonCode,
    'generic_shell_forbidden',
  );
  assert.equal(
    validateDisciplineSandboxRequest(
      {
        disciplineId: 'c17_compile_test',
        sourceCode: '#include <stdlib.h>\nint main(void){system("id");return 0;}',
        requestedCpuMs: 500,
        requestedWallMs: 1000,
        requestedMemoryMb: 64,
      },
      qualifiedProfiles,
    ).reasonCode,
    'unknown_or_unqualified_discipline',
  );

  const sanitized = sanitizeDisciplineSandboxOutput('hello\0\x07world12345', 10);
  assert.equal(sanitized.text, 'helloworld');
  assert.equal(sanitized.truncated, true);

  // S8-R1-F3 regressions: invalid manualMastery rejected, duplicate eventId deduplicated, non-UTC offset chronologically sorted
  assert.throws(() =>
    evaluateSkillLearningObservations({
      ownerId: 'owner-1',
      skillId: 'fourier',
      manualMastery: 50,
      events: [],
      bktEnabled: false,
    }),
  );
  const dedupAndTz = evaluateSkillLearningObservations({
    ownerId: 'owner-1',
    skillId: 'fourier',
    manualMastery: 35,
    events: [
      {
        eventId: 'dup-1',
        ownerId: 'owner-1',
        skillId: 'fourier',
        kind: 'unaided_attempt',
        correct: false,
        observedAtUtc: '2026-12-12T10:00:00+02:00', // 08:00Z (EARLIER!)
      },
      {
        eventId: 'dup-1', // duplicate replay MUST be ignored
        ownerId: 'owner-1',
        skillId: 'fourier',
        kind: 'unaided_attempt',
        correct: false,
        observedAtUtc: '2026-12-12T10:00:00+02:00',
      },
      {
        eventId: 'later-2',
        ownerId: 'owner-1',
        skillId: 'fourier',
        kind: 'unaided_attempt',
        correct: true,
        observedAtUtc: '2026-12-12T09:00:00Z', // 09:00Z (LATER!)
      },
    ],
    bktEnabled: true,
  });
  assert.equal(dedupAndTz.unaidedAttemptCount, 2);
  assert.equal(dedupAndTz.uncertaintyBand, 'low_evidence');

  // Verify chronological BKT ordering matches explicit UTC order (false at 08:00Z then true at 09:00Z)
  const utcOrdered = evaluateSkillLearningObservations({
    ownerId: 'owner-1',
    skillId: 'fourier',
    manualMastery: 35,
    events: [
      { eventId: 'a', ownerId: 'owner-1', skillId: 'fourier', kind: 'unaided_attempt', correct: false, observedAtUtc: '2026-12-12T08:00:00Z' },
      { eventId: 'b', ownerId: 'owner-1', skillId: 'fourier', kind: 'unaided_attempt', correct: true, observedAtUtc: '2026-12-12T09:00:00Z' },
    ],
    bktEnabled: true,
  });
  assert.equal(dedupAndTz.bktMasteryProbability, utcOrdered.bktMasteryProbability);

  // S8-R1-F4 regressions: UTF-8 multibyte boundary safe truncation (no U+FFFD, bytes <= maxBytes) + C17/Python/ngspice bypasses + NaN profile cap
  const utf8Trunc = sanitizeDisciplineSandboxOutput('ééé', 3);
  assert.equal(utf8Trunc.text, 'é');
  assert.equal(utf8Trunc.text.includes('\uFFFD'), false);
  assert.ok(Buffer.byteLength(utf8Trunc.text, 'utf8') <= 3);
  assert.equal(utf8Trunc.truncated, true);

  const allQualified = Object.fromEntries(
    Object.entries(DEFAULT_DISCIPLINE_SANDBOX_PROFILES).map(([k, v]) => [k, { ...v, qualified: true }]),
  );
  const bypasses = [
    ['c17_compile_test', '#include <fcntl.h>\nint main(void){return 0;}'],
    ['c17_compile_test', '#include "unistd.h"\nint main(void){return 0;}'],
    ['c17_compile_test', 'int (*f)(const char*) = system;'],
    ['control_python', 'from os import system\nsystem("id")'],
    ['control_python', 'open("/etc/passwd").read()'],
    ['control_python', 'getattr(__builtins__, "eval")("1+1")'],
    ['circuit_lcapy_ngspice', 'V1 1 0 5\nshell id\n.end'],
  ];
  for (const [disc, code] of bypasses) {
    assert.equal(
      validateDisciplineSandboxRequest(
        { disciplineId: disc, sourceCode: code, requestedCpuMs: 500, requestedWallMs: 1000, requestedMemoryMb: 64 },
        allQualified,
      ).reasonCode,
      'unknown_or_unqualified_discipline',
      `expected server-frozen block for ${disc}: ${code}`,
    );
  }
  assert.equal(
    validateDisciplineSandboxRequest(
      { disciplineId: 'c17_compile_test', sourceCode: 'int main(void){return 0;}', requestedCpuMs: 500, requestedWallMs: 1000, requestedMemoryMb: 64 },
      { ...allQualified, c17_compile_test: { ...allQualified.c17_compile_test, maxCpuMs: Number.NaN } },
    ).reasonCode,
    'unknown_or_unqualified_discipline',
  );
});
