// epub.js's own page view, to build ours on (it ships no types for it)
declare module "epubjs/src/managers/views/iframe" {
  export default class IframeView {
    constructor(section: unknown, options: unknown);
    load(contents: string): Promise<unknown>;
  }
}
