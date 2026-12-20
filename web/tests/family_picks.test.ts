import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  canSaveCut, familyNotice, familyWinners, moveCutItem, openCut, toggleCutItem, type Ballot,
} from '../src/lib/familyPicks';

const ballot: Ballot = {
  edit: true, owner: false, now: 100, poll: {id:4,closes:1000}, participants:3, projects:[], restricted:[],
  items: [{id:5, video:false, count:2, mine:true},{id:4, video:true, count:2, mine:true},
    {id:8, video:false, count:1, mine:false},{id:9, video:false, count:0, mine:false}],
};

test('家庭选片处理并列、来源类型、增减和无损排序', () => {
  assert.deepEqual(familyWinners(ballot.items), [5,4]);
  assert.deepEqual(familyWinners([ballot.items[3]]), []);
  const movie = openCut(ballot,'movie','夏日')!;
  const trip = openCut(ballot,'trip','夏日')!;
  assert.deepEqual(movie.ids,[5,8]);
  assert.deepEqual(trip.ids,[5,4,8]);
  assert.deepEqual(toggleCutItem(movie, ballot.items[1]), movie);
  assert.deepEqual(toggleCutItem(movie, ballot.items[3]).ids, [5,8,9]);
  assert.deepEqual(toggleCutItem(movie, ballot.items[2]).ids, [5]);
  assert.deepEqual(moveCutItem(movie,1,-1).ids,[8,5]);
  assert.deepEqual(moveCutItem(movie,0,-1).ids,[5,8]);
  assert.deepEqual(movie.ids,[5,8]);
  assert.equal(canSaveCut(ballot,movie),true);
  assert.equal(canSaveCut(ballot,{...movie,ids:[4]}),false);
  assert.equal(canSaveCut(ballot,{...movie,ids:[5,5]}),false);
});

test('重建不可用的作品需要创建者确认当前版本和项目范围', () => {
  const source = {...ballot, owner:true, rebuild:{trip:{version: 4, stamp:'checked'}}};
  const cut = openCut(source,'trip','旅行')!;
  assert.equal(cut.version,4);
  assert.equal(canSaveCut(source,cut),true);
  assert.equal(openCut({...source,owner:false},'trip','旅行'),null);
  assert.equal(canSaveCut({...source,owner:false},cut),false);
  assert.equal(canSaveCut(source,{...cut,rebuildStamp:'old'}),false);
  assert.equal(canSaveCut({...source,rebuild:{}},cut),false);
});

test('权限变化、过期作品和已读动态不能被重复提交或展示', () => {
  const movie = {...openCut(ballot,'movie','家人')!,version:2};
  const changed = {...ballot,projects:[movie]};
  assert.equal(canSaveCut(changed,{...movie,version:1}),false);
  assert.equal(canSaveCut({...changed,edit:false},movie),false);
  assert.equal(canSaveCut({...changed,items:[]},movie),false);
  assert.equal(openCut({...changed,restricted:['movie']},'movie','家人'),null);
  assert.equal(openCut({...ballot,edit:false},'trip','家人'),null);
  const next = openCut(changed,'movie','家人')!;
  next.ids.pop();
  assert.deepEqual(movie.ids,[5,8]);
  const news = {album:1,latest:9,added:7,reacted:9};
  assert.equal(familyNotice(news,0),'新照片和互动');
  assert.equal(familyNotice(news,7),'有新互动');
  assert.equal(familyNotice(news,9),'');
  assert.equal(familyNotice({album:2,latest:2},1),'有新照片');
});
