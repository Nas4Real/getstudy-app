import test from 'node:test';
import assert from 'node:assert/strict';
import {pdfResponse} from '../src/lib/ai/pdf.ts';

const valid = {status:206,size:5,first:1,last:3,data:'AAEC'};

test('a broken RPC response cannot become a PDF or partial quote', () => {
  for (const invalid of [
    null, [], '', {status:200}, {...valid,size:0}, {...valid,size:6_000_000},
    {...valid,first:-1}, {...valid,last:5}, {...valid,first:0.5},
    {...valid,first:4}, {...valid,status:200}, {...valid,status:302},
    {...valid,data:'AAEC!'}, {...valid,data:'AA=='}, {...valid,data:null},
  ]) assert.equal(pdfResponse(invalid,false), undefined);
});

test('a partial read preserves each byte and forbids caching or embedding by other origins', async () => {
  const response = pdfResponse(valid,false);
  assert.deepEqual(new Uint8Array(await response.arrayBuffer()),Uint8Array.of(0,1,2));
  assert.equal(response.status,206);
  assert.equal(response.headers.get('content-range'),'bytes 1-3/5');
  assert.equal(response.headers.get('content-length'),'3');
  assert.equal(response.headers.get('cross-origin-resource-policy'),'same-origin');
  assert.equal(response.headers.get('cache-control'),'private, no-store, no-transform');
  assert.equal(response.headers.get('content-disposition'),'inline; filename="source.pdf"');
});
