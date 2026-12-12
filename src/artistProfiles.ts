// Brief facts checked against public profiles at https://music.163.com/artist/desc?id=<source ID>.
// Match both the chart identity and display name to avoid reusing a bio after a credit change.
const profiles: Record<string, readonly [name: string, bio: string]> = {
  'artist-b0d649d96e706a834bf215ca': ['孙燕姿', '新加坡流行歌手。2000 年出道，代表作有《天黑黑》和《遇见》。'], // 9272
  'artist-adcd2bdb8b640493925c920f': ['Ayumu Imazu', '来自大阪的唱作人，兼做编舞，用日语和英语创作。'], // 35763903
  'artist-90b6674e9016a3867f2f933f': ['Gareth.T', '香港唱作人汤令山，艺名 Gareth.T。'], // 32944030
  'artist-96f897b0c7716b4146218e2a': ['林俊杰', '2003 年以首张专辑《乐行者》出道，次年推出《江南》。'], // 3684
  'artist-a24aa150554accf2e81a3005': ['徐佳莹', '创作歌手，曾凭首张个人专辑获得金曲奖最佳新人奖。'], // 9940
  'artist-105a7134f31899e6bf28ee2c': ['李荣浩', '歌手、制作人兼吉他手，首张个人专辑为《模特》。'], // 4292
  'artist-8fac2f2be1b3391530cd221a': ['Official髭男dism', '2012 年组建的日本乐队，2018 年正式出道。'], // 1064050
  'artist-60ac95fa826dd58a95df78bd': ['HOYO-MiX', '米哈游旗下的游戏音乐创作团队。'], // 12487174
  'artist-1ce47afdbc37fc28bd8b2855': ['邓紫棋', '香港流行歌手，参与词曲创作和音乐制作。'], // 7763
  'artist-5f90899dc140dcd34627c32f': ['宇多田ヒカル', '日本创作歌手，出生于纽约，也担任音乐制作人。'], // 18122
  'artist-784acbfe61aa5844d8798053': ['李佳薇', '来自马来西亚森美兰州的华语歌手。'], // 8753
  'artist-07eb97fa0d2b965eb380673c': ['YOASOBI', '日本音乐组合，由 Ayase 创作词曲，ikura 担任主唱。'], // 33927412
  'artist-3da47105c65f53cd8e17bf74': ['许嵩', '独立创作词曲并制作音乐，2006 年开始发表作品。'], // 5771
  'artist-e485fe4307e8454e569ea35f': ['陈奕迅', '香港流行歌手，代表作有《十年》和《K歌之王》。'], // 2116
  'artist-5114fece32d50cf7879e085a': ['Mariah Carey', '美国流行歌手，兼任词曲作者和唱片制作人。'], // 66355
  'artist-1da5fb8608147cc654f6629c': ['Don Toliver', '来自美国休斯顿的音乐人。'], // 14253161
  'artist-9e07f31b9a060724eb36c232': ['ヨルシカ', '日本摇滚组合，2017 年由 n-buna 和 suis 组建。'], // 12390232
  'artist-6fa465eab5209945b73fcc55': ['方大同', '唱作人、音乐制作人，首张专辑《SoulBoy》于 2005 年发行。'], // 2738
  'artist-bd8b53a6d02f4d439dec9498': ['9Lana', '日本歌手，擅长用不同音色演绎歌曲里的角色。'], // 50971716
  'artist-683ab57a0f7ce050f713c64c': ['Dua Lipa', '生于伦敦的流行歌手、词曲作者。'], // 1135086
  'artist-b2e0cc9b13bea674a4e1f248': ['薛之谦', '华语流行歌手，也从事音乐制作。'], // 5781
  'artist-5b84aadbbabb7ca36ad07320': ['梁静茹', '来自马来西亚森美兰州的华语流行歌手。'], // 8325
  'artist-5605cb5cd3f1cd622675ddde': ['Lana Del Rey', '美国创作歌手，出生于纽约州。'], // 66212
  'artist-4408328d1c0d3a1b7f877200': ['DECO*27', '音乐创作风格融合摇滚和电子乐。'], // 14001
  'artist-14fb2ee7c7f9b4c0067e3c88': ['杨丞琳', '华语歌手、演员，出生于台北。'], // 10199
  'artist-06016166b69b1601a18144d7': ['A-Lin', '第 34 届金曲奖最佳华语女歌手，演唱作品有《挚友》。'], // 7063
  'artist-dbfb56129d008565f9669811': ['Mili', '由作曲人 Kasai Yamato 和歌手 Momocashew 发起的乐团。'], // 339594
  'artist-2fc773fedfc8115b7c1b7b6a': ['7co', '由芦田菜名子和制作人 RYUJA 于 2022 年发起的音乐企划。'], // 51716755
  'artist-dc0bbf2ec6581542850762ec': ['周深', '华语歌手，2014 年参加第三季《中国好声音》。'], // 1030001
  'artist-15e7511711830fca84a5941d': ['Kroi', '由主唱、吉他手、贝斯手、鼓手和键盘手组成的日本乐队。'], // 34155137
  'artist-75b7e451c0bb13cbf90383cc': ['莫文蔚', '香港歌手、演员，也参与音乐制作。'], // 8926
  'artist-38f6c4f05811c7ba7c90fa95': ['TizzyT', '说唱歌手、音乐创作人，本名谢锐韬。'], // 1204010
  'artist-ec6ac00dac6b8dd5fa26eb8c': ['洛天依Official', '2012 年推出的中文虚拟歌手，使用 VOCALOID 等歌声合成技术。'], // 906118
  'artist-4049fa2760a92823916c609e': ['Dizzy Dizzo (蔡诗芸)', '出生于悉尼，2005 年推出首张专辑《紫外线》。'], // 7245
  'artist-39d0bbeff74fe363b0ff8e80': ['あばらや', '2022 年以《END》开始发表歌声合成作品。'], // 61753855
  'artist-8f1d416017074ff187bcec2b': ['*Luna', '以 VOCALOID 进行创作的音乐制作人。'], // 12323325
  'artist-cb717a273a518fdd50ebedb3': ['kyiku', '从事作曲、编曲，以 VOCALOID 创作歌曲。'], // 58520310
  'artist-ba091325fe96746695606ec9': ['颜人中', '华语流行唱作人，曾在中国文化大学学习戏剧。'], // 31376161
  'artist-7af051e96a80f85239577fcb': ['Fozik佛子克', '流行音乐词曲作者，参与创作了郑润泽的《彻夜》。'], // 33937543
  'artist-a5a07b182b568e5a0fcdb030': ['曾沛慈', '华语歌手、演员，曾参加第二届《超级星光大道》。'], // 10763
  'artist-a25c6c372e51666673f2ac73': ['supercell', '以 ryo 为核心的音乐团体，早期以 VOCALOID 作品受到关注。'], // 21397
  'artist-8310da46df29375bd1b5d7aa': ['幾田りら', '日本唱作人，也以 ikura 的名字担任 YOASOBI 主唱。'], // 35488854
}

export function artistProfile(id: string, name: string) {
  const profile = profiles[id]
  return profile?.[0] === name ? profile[1] : undefined
}
