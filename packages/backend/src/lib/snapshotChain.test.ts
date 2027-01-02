import { describe, expect, it } from 'vitest';
import { foldable, isPassingLayer, layerTarget, madeByUs, unread, type ImageTree } from './snapshotChain.js';

const T = '/templates/noble.qcow2';
const D = '/vms/u/disk.qcow2';
const O1 = '/vms/u/u-vda-s1.qcow2';
const O2 = '/vms/u/u-vda-s2.qcow2';
const R1 = '/vms/u/u-vda-revert-1.qcow2';
const own = new Set([D, O1, O2, R1]);

/** The merges a tree calls for, what is deleted once they are done, and what is deleted if none of them works. All of `layers` are ones it was known to read. */
function plan(chain: string[], kept: string[][], layers = [O1, O2, R1], holding: string[] = []) {
  const tree: ImageTree = { disks: [{ target: 'vda', chain }], kept, holding: new Set(holding), own, layers };
  const folds = foldable(tree);
  const done = folds.length > 0 ? chain.slice(chain.indexOf(folds[0].base)) : chain;
  return { folds, leftovers: unread({ ...tree, disks: [{ target: 'vda', chain: done }] }, layers), ifTheyFail: unread(tree, layers) };
}

describe('foldable and unread', () => {
  it('merges the only snapshot into the disk, and never into the template', () => {
    expect(plan([O1, D, T], [], [O1])).toEqual({ folds: [{ target: 'vda', top: O1, base: D, through: [] }], leftovers: [O1], ifTheyFail: [] });
  });

  it('merges the newest of two and stops at what the older one goes back to', () => {
    expect(plan([O2, O1, D, T], [[D, T]], [O1, O2])).toEqual({ folds: [{ target: 'vda', top: O2, base: O1, through: [] }], leftovers: [O2], ifTheyFail: [] });
  });

  it('changes nothing for an older one that the newer one is built on', () => {
    expect(plan([O2, O1, D, T], [[O1, D, T]], [O1, O2])).toEqual({ folds: [], leftovers: [], ifTheyFail: [] });
  });

  it('merges everything at once when the last snapshot goes', () => {
    expect(plan([O2, O1, D, T], [], [O1, O2])).toEqual({
      folds: [{ target: 'vda', top: O2, base: D, through: [O1] }],
      leftovers: [O1, O2],
      ifTheyFail: [],
    });
  });

  describe('after going back to a snapshot', () => {
    it('merges what has been written since into the disk, and drops what was abandoned', () => {
      expect(plan([R1, D, T], [], [O1, R1])).toEqual({ folds: [{ target: 'vda', top: R1, base: D, through: [] }], leftovers: [O1, R1], ifTheyFail: [O1] });
    });

    it('keeps the disk as it is while a snapshot on the other branch is read through it', () => {
      // s2 goes back to O1, which is a layer on the disk: merging R1 into the disk would change s2.
      expect(plan([R1, D, T], [[O1, D, T]])).toEqual({ folds: [], leftovers: [O2], ifTheyFail: [O2] });
    });

    it('drops the other branch once nothing goes back to it', () => {
      expect(plan([R1, D, T], [[D, T]])).toEqual({ folds: [], leftovers: [O1, O2], ifTheyFail: [O1, O2] });
    });
  });

  it('never merges from an image a snapshot goes back to', () => {
    expect(plan([O1, D, T], [[O1, D, T]], [O1]).folds).toEqual([]);
  });

  it('never lets go of what the VM is on, however much of it could be merged', () => {
    for (const chain of [[O1, D, T], [O2, O1, D, T], [R1, O2, O1, D, T]]) {
      const { ifTheyFail } = plan(chain, []);
      expect(ifTheyFail.filter((file) => chain.includes(file))).toEqual([]);
    }
  });

  describe('with snapshots kept inside an image', () => {
    it('still merges what a copy left behind into that image', () => {
      expect(plan([O1, D, T], [], [O1], [D])).toEqual({ folds: [{ target: 'vda', top: O1, base: D, through: [] }], leftovers: [O1], ifTheyFail: [] });
    });

    it('never merges such an image into another, which would lose them', () => {
      expect(plan([O1, D, T], [], [O1], [O1])).toEqual({ folds: [], leftovers: [], ifTheyFail: [] });
      expect(plan([O2, O1, D, T], [], [O1, O2], [O1])).toEqual({ folds: [{ target: 'vda', top: O2, base: O1, through: [] }], leftovers: [O2], ifTheyFail: [] });
    });

    it('never drops one, even if nothing else is read through it', () => {
      expect(unread({ disks: [{ target: 'vda', chain: [D, T] }], kept: [], holding: new Set([O1]), own, layers: [O1, O2] }, [O1, O2])).toEqual([O2]);
    });
  });

  it('leaves a disk with no snapshots alone', () => {
    expect(plan(['/vms/u/extra-disk-1.qcow2'], [], [])).toEqual({ folds: [], leftovers: [], ifTheyFail: [] });
    expect(plan([D], [], [])).toEqual({ folds: [], leftovers: [], ifTheyFail: [] });
  });

  it('treats each disk by itself: one that was merged and one that could not be', () => {
    const E = '/san/u/extra-disk-1.qcow2';
    const E1 = '/san/u/u-vdb-s1.qcow2';
    const tree: ImageTree = {
      disks: [{ target: 'vda', chain: [O1, D, T] }, { target: 'vdb', chain: [E1, E] }],
      kept: [],
      holding: new Set(),
      own: new Set([D, O1, E, E1]),
      layers: [O1, E1],
    };
    expect(foldable(tree)).toEqual([{ target: 'vda', top: O1, base: D, through: [] }, { target: 'vdb', top: E1, base: E, through: [] }]);
    expect(unread(tree, [O1, E1])).toEqual([]);
    expect(unread({ ...tree, disks: [{ target: 'vda', chain: [D, T] }, { target: 'vdb', chain: [E1, E] }] }, [O1, E1])).toEqual([O1]);
  });
});

describe('unread, of what nobody can vouch for', () => {
  const uuid = 'ab71edf8-96f6-4425-ab08-ba4e4ead7f31';
  const at = (name: string, folder = '/san/a') => `${folder}/${uuid}-vda-${name}.qcow2`;
  const tree = (chain: string[], layers: string[]): ImageTree => ({ disks: [{ target: 'vda', chain }], kept: [], holding: new Set(), own: new Set(), layers });

  it('leaves a copy somebody made by hand, though it is named as a layer would be', () => {
    expect(unread(tree([D, T], [at('s2'), at('s2-copy')]), [at('s2')])).toEqual([at('s2')]);
    expect(unread(tree([D, T], [at('s2-copy')]), [])).toEqual([]);
  });

  it('drops what only VirtPilot names so, whether or not anything knows of it', () => {
    const passing = [at('revert-1789000000000'), at('vpbk-20261230T101500Z-0a1b2c'), at('vpclone-mjw3k2a1')];
    expect(unread(tree([D, T], passing), [])).toEqual(passing);
    // As a person might put it.
    expect(unread(tree([D, T], [at('revert-monday'), at('vpbk-old')]), [])).toEqual([]);
  });

  it('knows a file by its name, as a folder that is a link shows each of its files twice', () => {
    const [s1, again] = [at('s1'), at('s1', '/san/b')];
    expect(unread(tree([s1, D, T], [s1, again]), [s1, again])).toEqual([]);
    expect(unread(tree([D, T], [s1, again]), [s1])).toEqual([s1, again]);
  });
});

describe('madeByUs', () => {
  const U = '3633a961-f385-4494-8df1-237787710c4f';
  const of = (...names: string[]) => names.map((name) => `/pool/${U}-vda-${name}.qcow2`);

  it('takes the layers it knows of, by their names, and those that only VirtPilot names so', () => {
    const files = of('one', 'revert-1766000000000', 'vpbk-20270102T030000Z-0a1b2c', 'vpclone-mjv3k2ab');
    expect(madeByUs(files, [`/other/way/to/it/${U}-vda-one.qcow2`])).toEqual(files);
  });

  it('leaves a copy that somebody made of one, and a layer of a snapshot nobody knows of any more', () => {
    expect(madeByUs(of('one.before-upgrade', 'one-copy', 'two', 'revert-old'), of('one'))).toEqual([]);
  });
});

describe('layerTarget', () => {
  const uuid = 'ab71edf8-96f6-4425-ab08-ba4e4ead7f31';
  it('knows the layers snapshots make', () => {
    expect(layerTarget(`/x/${uuid}-vda-before-upgrade.qcow2`, uuid)).toBe('vda');
    expect(layerTarget(`/x/${uuid}-vdb-revert-1789000000000.qcow2`, uuid)).toBe('vdb');
  });
  it('knows those a backup or a clone had the VM write to', () => {
    expect(layerTarget(`/x/${uuid}-vda-vpbk-20261230-101500.qcow2`, uuid)).toBe('vda');
  });
  it('leaves disks and other VMs alone', () => {
    expect(layerTarget('/x/disk.qcow2', uuid)).toBeNull();
    expect(layerTarget('/x/extra-disk-1.qcow2', uuid)).toBeNull();
    expect(layerTarget(`/x/00000000-0000-4000-8000-000000000000-vda-s1.qcow2`, uuid)).toBeNull();
    expect(layerTarget(`/x/${uuid}-nvram.fd`, uuid)).toBeNull();
  });
});

describe('isPassingLayer', () => {
  const uuid = 'ab71edf8-96f6-4425-ab08-ba4e4ead7f31';
  it('tells the layers of a copy from those of a snapshot', () => {
    expect(isPassingLayer(`/x/${uuid}-vda-vpbk-20261230-101500.qcow2`, uuid)).toBe(true);
    expect(isPassingLayer(`/x/${uuid}-vdb-vpclone-1789000000000-2.qcow2`, uuid)).toBe(true);
    expect(isPassingLayer(`/x/${uuid}-vda-before-vpbk-1.qcow2`, uuid)).toBe(false);
    expect(isPassingLayer('/x/disk.qcow2', uuid)).toBe(false);
  });
});
