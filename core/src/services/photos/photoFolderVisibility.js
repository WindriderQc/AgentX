'use strict';
const path = require('node:path').posix;
const { hash } = require('./phoneLibrary');
const { fail } = require('./importFiles');
const { loadExcludedGalleryContent } = require('./photoLibrarySourceExclusions');
const SHA = /^[a-f0-9]{64}$/;
const UUID_PATH = '[a-f0-9-]{36}';
const groupPatterns = groups => groups.map(group => new RegExp('^' + UUID_PATH + '/' + group + '/'));

function createPhotoFolderVisibility({ cards, bridge, config, exclusions = loadExcludedGalleryContent,
  rules = () => cards.db.collection('photo_gallery_folder_visibility') }) {
  function scope() {
    const value = config();
    if (!value) throw fail('PHOTO_PROCESSING_NOT_CONFIGURED', 'Photo library is not configured');
    return value.libraryId;
  }
  const imageScope = libraryId => ({libraryId, 'metadata.type':'IMAGE', 'analysis.state':'completed',
    'analysis.card.proposal.description': { $type:'string' }});
  async function listFor(libraryId) {
    return rules().find({libraryId}, {projection:{_id:0,group:1,label:1}}).sort({label:1}).toArray();
  }
  async function preview({ sha256 }) {
    if (typeof sha256 !== 'string' || !SHA.test(sha256)) throw fail('INVALID_FOLDER_SOURCE','Expected a gallery image');
    const libraryId = scope();
    const card = await cards.findOne({...imageScope(libraryId),_id:sha256}).select('projection').lean();
    const src = card?.projection;
    if (!src?.relativePath) throw fail('INVALID_FOLDER_SOURCE','This image has no verified import folder');
    const pieces = src.relativePath.split('/');
    const group = pieces[1];
    if (pieces.length !== 3 || pieces[0] !== src.runId || !SHA.test(group))
      throw fail('INVALID_FOLDER_SOURCE','This image has no verified import folder');
    const entry = await bridge.call({op:'occurrence',runId:src.runId,requestId:src.requestId});
    const sourcePath = entry?.source?.relativePath;
    if (typeof sourcePath !== 'string' || entry?.backup?.sha256 !== sha256)
      throw fail('INVALID_FOLDER_SOURCE','The import receipt does not match this image');
    const directory = path.dirname(sourcePath);
    if (directory === '.' || hash(directory) !== group)
      throw fail('INVALID_FOLDER_SOURCE','The import receipt does not match the gallery folder');
    const match = {...imageScope(libraryId), 'projection.relativePath': groupPatterns([group])[0]};
    const [count, frameCount] = await Promise.all([
      cards.countDocuments({...match,_id:{$nin:exclusions()}}),
      cards.countDocuments({...match,'frame.selected':true}),
    ]);
    return { libraryId, group, label:directory, count, frameCount };
  }
  async function hide(input) {
    const expected = input.expected;
    if (!expected || typeof expected !== 'object' || !SHA.test(expected.group || '') ||
        !Number.isSafeInteger(expected.count) || !Number.isSafeInteger(expected.frameCount))
      throw fail('INVALID_FOLDER_CONFIRMATION','Preview the folder before hiding it');
    const result = await preview(input);
    if (['group','count','frameCount'].some(k => result[k] !== expected[k]))
      throw fail('FOLDER_CONFIRMATION_CHANGED','Folder contents changed; preview it again');
    const {libraryId,group,label} = result;
    await rules().updateOne({_id:libraryId+':'+group},{$setOnInsert:{libraryId,group,label}},{upsert:true});
    return { group, label };
  }
  async function restore({ group }) {
    if (typeof group !== 'string' || !SHA.test(group)) throw fail('INVALID_FOLDER_SOURCE','Unknown folder');
    await rules().deleteOne({_id:scope()+':'+group});
    return { restored:true };
  }
  return {
    preview: async input => { const { libraryId, ...view } = await preview(input); return view; },
    hide, restore, list: () => listFor(scope()),
    groups: async libraryId => (await listFor(libraryId)).map(x=>x.group).filter(x=>typeof x==='string' && SHA.test(x))
  };
}
module.exports = { createPhotoFolderVisibility, groupPatterns };
