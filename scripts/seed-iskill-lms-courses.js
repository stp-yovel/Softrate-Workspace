const fs = require('fs');
const path = require('path');
const mongoose = require('mongoose');

const MONGO_URI =
  process.env.MONGO_URI ||
  'mongodb+srv://peoplesoft_db_user:jdaKGQQTcmvIFyCl@peoplesoft.rjdu5de.mongodb.net/';
const DB_NAME = 'hrdb_softrateglobalcom';
const COMPANY_ID = new mongoose.Types.ObjectId('6a16a279b6cbac52ba3f726d');

async function seed() {
  const dataPath = path.join(__dirname, 'iskill-lms-courses.json');
  const courses = JSON.parse(fs.readFileSync(dataPath, 'utf8'));

  const conn = await mongoose
    .createConnection(`${MONGO_URI}${DB_NAME}?retryWrites=true&w=majority`)
    .asPromise();

  const col = conn.collection('lmscourses');
  const now = new Date();

  for (const c of courses) {
    const videosWithIds = c.videos.map((v) => ({
      _id: new mongoose.Types.ObjectId(),
      ...v,
      createdAt: now,
      updatedAt: now,
    }));

    const existing = await col.findOne({ companyId: COMPANY_ID, code: c.code });
    if (existing) {
      await col.updateOne(
        { _id: existing._id },
        {
          $set: {
            title: c.title,
            description: c.description,
            category: c.category,
            visibility: c.visibility,
            status: c.status,
            videos: videosWithIds,
            updatedAt: now,
          },
        }
      );
      console.log(`Updated ${c.code} (${c.title}) - ${videosWithIds.length} videos`);
    } else {
      await col.insertOne({
        companyId: COMPANY_ID,
        title: c.title,
        code: c.code,
        description: c.description,
        category: c.category,
        bannerUrl: '',
        thumbnailUrl: '',
        visibility: c.visibility,
        status: c.status,
        videos: videosWithIds,
        createdAt: now,
        updatedAt: now,
      });
      console.log(`Inserted ${c.code} (${c.title}) - ${videosWithIds.length} videos`);
    }
  }

  const total = await col.countDocuments({ companyId: COMPANY_ID });
  console.log(`Total LMS courses in ${DB_NAME}: ${total}`);
  await conn.close();
  process.exit(0);
}

seed().catch((err) => {
  console.error('Seed failed:', err);
  process.exit(1);
});
