import { returned, reviewFixture, use } from './v2.4-review-fixture.mjs'
import { syncVersion } from '../src/shared/webdav-merge.ts'

export async function automaticReviewFixture() {
  const { work, other, late, early, aside } = await reviewFixture()
  const source = work.volumes[1].chapters[0]
  // 持有登记与交还线索分开。删除交还时，登记原句仍有可核对的保存版本。
  source.body = '夜色落在渡船上。\n' + returned
  const linked = work.volumes[1].chapters.slice(1).filter(({ id }) => id !== aside.id)
  for (const chapter of linked) chapter.body = use
  return {
    work: syncVersion(work).work, other, early, late, aside, source, linked,
    removed: source.body.replace('\n' + returned, ''),
  }
}
