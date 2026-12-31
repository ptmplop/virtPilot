// What a template or an ISO that arrives, from a browser or from a URL, is called on this host.

import path from 'path';
import { badRequest } from './httpError.js';

/** What an ISO will be called, from a name that may be of an archive it is in: debian.iso.gz and debian.tar.gz both become debian.iso. */
export function isoFilename(raw: string): string {
  const name = `${path.basename(raw.trim()).replace(/\.(?:tar\.gz|tgz|gz)$/i, '').replace(/\.iso$/i, '')}.iso`;
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,240}$/.test(name)) {
    throw badRequest('An ISO\'s file name must start with a letter or number and contain only letters, numbers, dots, hyphens and underscores.');
  }
  return name;
}

/**
 * What an image will be called. Only .qcow2 and .img are listed, so anything else gets the first
 * of those on the end: what is inside has to be qcow2 whatever it was called.
 */
export function templateFilename(raw: string): string {
  const name = path.basename(raw.trim()).replace(/\.(qcow2|img)$/i, (ext) => ext.toLowerCase());
  const listed = /\.(?:qcow2|img)$/.test(name) ? name : `${name}.qcow2`;
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,240}$/.test(listed)) {
    throw badRequest('A template\'s file name must start with a letter or number and contain only letters, numbers, dots, hyphens and underscores.');
  }
  return listed;
}
