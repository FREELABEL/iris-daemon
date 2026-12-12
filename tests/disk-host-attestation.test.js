// #195965: an encrypted IRIS machine's own PHI gate accepts its HOST's attestation — narrowly.
const { describe, it } = require('node:test')
const assert = require('node:assert/strict')
const { hostAttestation } = require('../lib/disk-encryption')
const mh = require('../daemon/machine-host-task')

const GOOD = JSON.stringify({ encrypted: true, method: 'luks', device: 'iris-m-phi-1', attested_by: 'host' })
const env = (v) => ({ IRIS_HOST_DISK_ATTESTATION: v })
const yes = () => true; const no = () => false

describe('hostAttestation', () => {
  it('accepts the host\'s word inside an IRIS machine when the attested device is the one under home', () => {
    assert.deepEqual(hostAttestation('/dev/mapper/iris-m-phi-1', { env: env(GOOD), isMachine: yes }),
      { encrypted: true, method: 'luks', detail: 'attested by the host (iris-m-phi-1)' })
  })
  it('never on a computer that is not an IRIS machine', () => {
    assert.equal(hostAttestation('/dev/mapper/iris-m-phi-1', { env: env(GOOD), isMachine: no }), null)
  })
  it('never when home is on a different device than the one attested', () => {
    assert.equal(hostAttestation('/dev/mapper/ubuntu--vg-ubuntu--lv', { env: env(GOOD), isMachine: yes }), null)
    assert.equal(hostAttestation('/dev/mapper/iris-m-other', { env: env(GOOD), isMachine: yes }), null)
  })
  it('never for a self-attestation, a "not encrypted" one, or junk', () => {
    for (const v of [
      JSON.stringify({ encrypted: true, device: 'iris-m-phi-1', attested_by: 'machine' }),
      JSON.stringify({ encrypted: false, device: 'iris-m-phi-1', attested_by: 'host' }),
      JSON.stringify({ encrypted: true, device: '../../dev/sda', attested_by: 'host' }),
      'not json', ''
    ]) assert.equal(hostAttestation('/dev/mapper/iris-m-phi-1', { env: env(v), isMachine: yes }), null, v)
  })
  it('without the variable, nothing changes', () => {
    assert.equal(hostAttestation('/dev/mapper/iris-m-phi-1', { env: {}, isMachine: yes }), null)
  })
})

describe('the host passes its attestation into the machine', () => {
  it('as IRIS_HOST_DISK_ATTESTATION, only for an encrypted machine', () => {
    const att = { encrypted: true, method: 'luks', device: 'iris-m-x', attested_by: 'host' }
    const enc = mh.runArgs('iris-m-x', 'ghcr.io/freelabel/iris-machine:1.0.5', 'small', '/tmp/e', '/var/lib/iris-machines/mnt/iris-m-x/data', att)
    const i = enc.indexOf(`IRIS_HOST_DISK_ATTESTATION=${JSON.stringify(att)}`)
    assert.ok(i > 0 && enc[i - 1] === '-e')
    const plain = mh.runArgs('iris-m-x', 'ghcr.io/freelabel/iris-machine:1.0.5', 'small', '/tmp/e')
    assert.ok(!plain.join(' ').includes('IRIS_HOST_DISK_ATTESTATION'))
  })
})
