// Substitute the atomic Mongo calls while exercising the publication owner.
function memoryPublicationsDb() {
  const rows = new Map();
  const key = id => JSON.stringify(id);
  return {
    rows,
    collection: () => ({
      findOne: async ({ _id, owner }) => {
        const row = rows.get(key(_id));
        return !owner || owner === row?.owner ? row || null : null;
      },
      async updateOne({ _id, owner, until }, { $set }, { upsert } = {}) {
        const prior = rows.get(key(_id));
        if (until?.$lte && prior?.until > until.$lte && upsert) throw Object.assign(new Error('duplicate key'), { code: 11000 });
        if (owner && (prior?.owner !== owner || prior.until <= until.$gt)) return { matchedCount: 0 };
        rows.set(key(_id), { ...prior, _id, ...$set });
        return { matchedCount: 1 };
      },
      deleteOne: async ({ _id, owner }) => { if (rows.get(key(_id))?.owner === owner) rows.delete(key(_id)); }
    })
  };
}

module.exports = { memoryPublicationsDb };
