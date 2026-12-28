import { spawnSync } from 'node:child_process';

const SUITES = [
  'test_crop_transport.py',
  'test_onnx_artifact.py',
  'test_vercel_oidc_auth.py',
  'test_pdf_pipeline_services.py',
  'test_sci_sandbox_service.py',
  'test_serve_embeddings.py',
  'test_stage4_embeddings.py',
  'test_stage5_cutover.py',
  'test_sec_v2_stage4.py',
];

function resolvePythonBin() {
  const configured = (process.env.GETSTUDY_PYTHON || '').trim();
  if (configured) return configured;
  const candidates = process.platform === 'win32' ? ['python', 'python3'] : ['python3', 'python'];
  for (const bin of candidates) {
    const probe = spawnSync(bin, ['--version'], { stdio: 'ignore' });
    if (probe.status === 0) return bin;
  }
  throw new Error('Could not find a working Python interpreter (set GETSTUDY_PYTHON or install python3).');
}

const pythonBin = resolvePythonBin();
for (const suite of SUITES) {
  const result = spawnSync(
    pythonBin,
    ['-B', '-m', 'unittest', 'discover', '-s', 'scripts', '-p', suite, '-v'],
    { stdio: 'inherit' },
  );
  if (result.error) throw result.error;
  if (result.status !== 0) {
    process.exit(result.status ?? 1);
  }
}
