import { InvalidArgumentError } from 'commander';
export function parseCount(value) {
    const parsed = Number(value);
    if (!/^\d+$/.test(value) || !Number.isSafeInteger(parsed) || parsed < 1) {
        throw new InvalidArgumentError('Must be a positive integer.');
    }
    return parsed;
}
//# sourceMappingURL=count-option.js.map