import { describe, expect, it } from 'bun:test'

import * as thrift from 'thrift'

import { readThrift } from './readwrite/read.js'
import { writeThrift } from './readwrite/write.js'

const { Type } = thrift.Thrift

const value = [
  [Type.BOOL, 1, true],
  [Type.I32, 3, -70000],
  [Type.I64, 4, 1234567890123],
  [Type.DOUBLE, 6, 1.5],
  [Type.STRING, 7, 'LINE'],
  [Type.STRING, 8, Buffer.from([0xff, 0x00, 0xfe])],
  [Type.STRUCT, 9, [[Type.STRING, 1, 'inner']]],
  [Type.LIST, 10, [Type.STRING, ['a', 'b']]],
  [Type.SET, 11, [Type.I32, [1, 2]]],
  [Type.MAP, 12, [Type.STRING, Type.I32, { one: 1 }]],
]

const decoded = {
  1: true,
  3: -70000,
  4: 1234567890123,
  6: 1.5,
  7: 'LINE',
  8: Buffer.from([0xff, 0x00, 0xfe]),
  9: { 1: 'inner' },
  10: ['a', 'b'],
  11: [1, 2],
  12: { one: 1 },
}

// The bytes thrift 0.20 wrote: LINE's servers must see no difference when the package moves.
describe('LINE thrift codec', () => {
  it.each([
    ['TBinaryProtocol', thrift.TBinaryProtocol, '800100010000000473796e630000000002000101080003fffeee900a00040000011f71fb04cb0400063ff80000000000000b0007000000044c494e450b000800000003ff00fe0c00090b000100000005696e6e6572000f000a0b00000002000000016100000001620e000b080000000200000001000000020d000c0b0800000001000000036f6e65000000010000'],
    ['TCompactProtocol', thrift.TCompactProtocol, '8221000473796e631125dfc508169693d89fee4727000000000000f83f18044c494e451803ff00fe1c1805696e6e6572001928016101621a2502041b0185036f6e65020000'],
  ] as const)('writes and reads the same %s bytes', (_name, protocol, hex) => {
    const bytes = writeThrift(value, 'sync', protocol)

    expect(Buffer.from(bytes).toString('hex')).toBe(hex)
    expect(readThrift(bytes, protocol)).toMatchObject({ data: decoded, _info: { fname: 'sync' } })
  })
})
