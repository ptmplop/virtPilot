// Must be imported before anything that touches a file: Node reads this once,
// when it first needs a thread.
//
// Every file operation takes one of these threads until the disk answers. Node
// starts with four, and a network share that has stopped answering holds each
// one that touches it, so four such calls stopped the whole dashboard, pages
// that need no share included. An idle thread costs next to nothing, but only
// with MALLOC_ARENA_MAX in the unit: with a store of memory for each, all of
// them kept the 16 MB that checking a password takes (2.18.0 to 2.18.4).
process.env.UV_THREADPOOL_SIZE ??= '64';

export {};
