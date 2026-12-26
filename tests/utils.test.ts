import { generateCombinations, normaliseMatchIdInput, randomElement, shuffle, shuffled } from '../src/utils';

describe('utils', () => {
  let random: jest.SpyInstance;

  /** Make Math.random return the given values in order (and fail the test if more are needed). */
  const randomValues = (...values: number[]) => {
    const queue = [...values];
    random.mockImplementation(() => {
      if (queue.length === 0) throw new Error('Math.random called more often than expected');
      return queue.shift()!;
    });
  };

  beforeEach(() => {
    random = jest.spyOn(Math, 'random');
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  describe('shuffle', () => {
    test('shuffles in place and returns the same array', () => {
      random.mockReturnValue(0);
      const input = [1, 2, 3, 4];

      const result = shuffle(input);

      expect(result).toBe(input);
      expect(input).toEqual([2, 3, 4, 1]);
    });

    test('keeps the order when every draw is just below 1', () => {
      random.mockReturnValue(0.999999);

      expect(shuffle(['a', 'b', 'c', 'd'])).toEqual(['a', 'b', 'c', 'd']);
    });

    test('is a Fisher-Yates shuffle from the back: draw i picks a partner in [0, i]', () => {
      // i=3: j=floor(0.5*4)=2 -> [a,b,d,c]; i=2: j=floor(0.1*3)=0 -> [d,b,a,c]; i=1: j=floor(0.9*2)=1 -> unchanged
      randomValues(0.5, 0.1, 0.9);

      expect(shuffle(['a', 'b', 'c', 'd'])).toEqual(['d', 'b', 'a', 'c']);
    });

    test('uses n-1 random draws', () => {
      random.mockReturnValue(0.3);

      shuffle([1, 2, 3, 4, 5]);

      expect(random).toHaveBeenCalledTimes(4);
    });

    test('is unbiased: every sequence of draws leads to a different permutation', () => {
      // For 4 elements there are 4*3*2 = 24 equally likely draw sequences and 24 permutations.
      const seen = new Set<string>();
      for (let a = 0; a < 4; a++) {
        for (let b = 0; b < 3; b++) {
          for (let c = 0; c < 2; c++) {
            randomValues((a + 0.5) / 4, (b + 0.5) / 3, (c + 0.5) / 2);
            seen.add(shuffle([1, 2, 3, 4]).join(''));
          }
        }
      }

      expect(seen.size).toBe(24);
    });

    test('always returns a permutation of the input', () => {
      jest.restoreAllMocks();
      const input = Array.from({ length: 50 }, (_, i) => i);

      const result = shuffle([...input]);

      expect([...result].sort((a, b) => a - b)).toEqual(input);
    });

    test('handles empty and single-element arrays without drawing', () => {
      randomValues();

      expect(shuffle([])).toEqual([]);
      expect(shuffle(['only'])).toEqual(['only']);
    });
  });

  describe('shuffled', () => {
    test('returns a shuffled copy and leaves the input alone', () => {
      random.mockReturnValue(0);
      const input = [1, 2, 3, 4];

      const result = shuffled(input);

      expect(result).not.toBe(input);
      expect(result).toEqual([2, 3, 4, 1]);
      expect(input).toEqual([1, 2, 3, 4]);
    });

    test('shuffles exactly like shuffle for the same draws', () => {
      randomValues(0.5, 0.1, 0.9, 0.5, 0.1, 0.9);

      expect(shuffled(['a', 'b', 'c', 'd'])).toEqual(shuffle(['a', 'b', 'c', 'd']));
    });
  });

  describe('randomElement', () => {
    test('picks index floor(random * length)', () => {
      const items = ['a', 'b', 'c', 'd'];

      random.mockReturnValue(0);
      expect(randomElement(items)).toBe('a');
      random.mockReturnValue(0.2499);
      expect(randomElement(items)).toBe('a');
      random.mockReturnValue(0.25);
      expect(randomElement(items)).toBe('b');
      random.mockReturnValue(0.74);
      expect(randomElement(items)).toBe('c');
      random.mockReturnValue(0.999999);
      expect(randomElement(items)).toBe('d');
    });

    test('returns the only element of a single-element array', () => {
      random.mockReturnValue(0.7);

      expect(randomElement(['only'])).toBe('only');
    });

    test('does not modify the array', () => {
      random.mockReturnValue(0.5);
      const items = [1, 2, 3];

      randomElement(items);

      expect(items).toEqual([1, 2, 3]);
    });

    test('throws for an empty array', () => {
      expect(() => randomElement([])).toThrow();
    });
  });

  describe('generateCombinations', () => {
    test('lists all combinations in lexicographic order of the input positions', () => {
      expect(generateCombinations(['a', 'b', 'c', 'd'], 2)).toEqual([
        ['a', 'b'],
        ['a', 'c'],
        ['a', 'd'],
        ['b', 'c'],
        ['b', 'd'],
        ['c', 'd'],
      ]);
    });

    test.each([
      [5, 0, 1],
      [5, 1, 5],
      [5, 2, 10],
      [5, 3, 10],
      [5, 5, 1],
      [7, 3, 35],
      [8, 4, 70],
    ])('C(%i, %i) = %i distinct combinations of the right size', (n, k, expected) => {
      const items = Array.from({ length: n }, (_, i) => i);

      const combinations = generateCombinations(items, k);

      expect(combinations).toHaveLength(expected);
      combinations.forEach((combination) => {
        expect(combination).toHaveLength(k);
        expect(new Set(combination).size).toBe(k);
      });
      expect(new Set(combinations.map((combination) => combination.join(','))).size).toBe(expected);
    });

    test('size 0 yields the single empty combination, also for an empty input', () => {
      expect(generateCombinations([1, 2, 3], 0)).toEqual([[]]);
      expect(generateCombinations([], 0)).toEqual([[]]);
    });

    test('yields nothing when more elements are asked for than exist', () => {
      expect(generateCombinations([1, 2], 3)).toEqual([]);
      expect(generateCombinations([], 1)).toEqual([]);
    });

    test('yields nothing for a negative size', () => {
      expect(generateCombinations([1, 2, 3], -1)).toEqual([]);
    });

    test('treats equal values at different positions as different elements', () => {
      expect(generateCombinations(['x', 'x', 'y'], 2)).toEqual([
        ['x', 'x'],
        ['x', 'y'],
        ['x', 'y'],
      ]);
    });

    test('does not modify the input', () => {
      const input = [1, 2, 3];

      generateCombinations(input, 2);

      expect(input).toEqual([1, 2, 3]);
    });
  });

  describe('normaliseMatchIdInput', () => {
    const FULL = '3f2a9c1e-7b4d-4e2a-9f1c-0a1b2c3d4e5f';

    test('leaves a full id and a short id as they are', () => {
      expect(normaliseMatchIdInput(FULL)).toBe(FULL);
      expect(normaliseMatchIdInput('3f2a9c1e')).toBe('3f2a9c1e');
    });

    test('ignores case, surrounding blanks and backticks', () => {
      expect(normaliseMatchIdInput('  3F2A9C1E ')).toBe('3f2a9c1e');
      expect(normaliseMatchIdInput('`3f2a9c1e`')).toBe('3f2a9c1e');
    });

    test('accepts the name of the match channel, with or without the #', () => {
      expect(normaliseMatchIdInput('match-3f2a9c1e')).toBe('3f2a9c1e');
      expect(normaliseMatchIdInput('#match-3f2a9c1e')).toBe('3f2a9c1e');
      expect(normaliseMatchIdInput(' #Match-3F2A9C1E')).toBe('3f2a9c1e');
    });

    test('gives an empty string for nothing', () => {
      expect(normaliseMatchIdInput('   ')).toBe('');
      expect(normaliseMatchIdInput('match-')).toBe('');
    });
  });
});
