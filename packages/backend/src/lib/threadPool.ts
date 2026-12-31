// Must be imported before anything that touches a file: Node reads this once,
// when it first needs a thread.
//
// Every file operation takes one of these threads until the disk answers. Node
// starts with four, and a network share that has stopped answering holds each
// one that touches it, so four such calls stopped the whole dashboard, pages
// that need no share included. An idle thread costs next to nothing.
process.env.UV_THREADPOOL_SIZE ??= '64';

export {};
