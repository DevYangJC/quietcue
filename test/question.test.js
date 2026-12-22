'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');

const { isQuestion } = require('../src/lib/text');

function check(expected, list) {
  const wrong = list.filter((s) => isQuestion(s) !== expected);
  assert.deepEqual(wrong, [], expected ? '这些应该算提问' : '这些不该算提问');
}

test('isQuestion：反馈过的误判', () => {
  check(false, [
    '我先介绍一下我们团队',
    '我来说一下今天的安排',
    '这几个需求我们下周做',
    '这个功能怎么做我们已经定了',
    '有没有问题都可以先记下来',
    'I will describe the plan',
    'That is what we did last year',
  ]);
  check(true, [
    '讲你最有挑战的项目',
    '说说你的优势',
    '聊聊你上一份工作',
    '能介绍一下你们团队吗',
    '你先介绍一下你们团队',
    '我想了解一下你们的报价',
    'What did you do last year',
    'Tell me about yourself',
  ]);
});

test('isQuestion：自己要说、要做的事不算提问', () => {
  check(false, [
    '下面我给大家演示一下这个功能',
    '我跟你说一下我们为什么这么设计',
    '给你们介绍一下我们公司',
    '我们先内部讨论一下能不能做',
    '我确认一下是否可以上线，晚点回复你',
    '让我想一下怎么说',
    '我知道你们为什么选这个方案',
    '先介绍一下我们公司的背景',
    '我回去问一下领导',
    '他来给大家讲一下技术方案',
    "Let me walk you through the plan",
    "I'll tell you about our team",
    'I can explain how it works',
  ]);
});

test('isQuestion：疑问词没有在发问', () => {
  check(false, [
    '什么时候上线我们还在讨论',
    '预算多少我们回头再说',
    '谁都可以参加',
    '什么都行',
    '有什么问题随时联系我',
    '有什么问题，随时联系我',
    '无论你们选哪个我们都支持',
    '不管多少钱，我们都要做',
    '最近几个月增长不错',
    '过几天再说',
    '我们有几个需求要改',
    '哪怕晚一点也没关系',
    '文档什么的都准备好了',
    '这就是为什么我们要重构',
    '他时不时会过来',
    '不不不，我不是这个意思',
    '你刚才说的很好',
    '你介绍得很清楚',
    '说实话我觉得不错',
    '我还在路上呢',
    'When we launched it, sales went up',
    'What we need is more time',
    'This is how we do it',
    'The team, which is based in Berlin, did a great job',
    'I know why they left',
    'He is the person who built it',
  ]);
});

test('isQuestion：没带问号的提问', () => {
  check(true, [
    '有没有什么建议',
    '你们团队有几个人',
    '第几个版本加的这个功能',
    '你们是做什么的',
    '这个项目是谁负责的',
    '你们用自研还是外包',
    '是按月收费还是按年收费',
    '你们是不是都用 React',
    '为什么都选这个方案',
    '你们怎么也在用这个',
    '什么时候我们能上线',
    '你怎么知道我们已经上线了',
    '能不能下周再定',
    '哪些需求已经确定了',
    '你们愿不愿意先试用',
    '这个功能做过没有',
    '那你的缺点呢',
    '你们怎么看我们的方案',
    '我不太明白你们为什么这么贵',
    '我先说一下背景，你们打算怎么收费',
    '不管怎么说，你们什么时候能交付',
    '谁来负责后面的维护',
    'So what was your role in that project',
    'How many people are on your team',
    'Why do you want to leave',
    'Which framework do you prefer',
    'Did you use Kubernetes',
    'Is there any risk',
    'Okay, how about the budget',
  ]);
});

test('isQuestion：请对方说的祈使句', () => {
  check(true, [
    '请介绍项目背景',
    '讲一个你失败的经历',
    '谈谈对这个行业的理解',
    '我想请你讲讲架构设计',
    '我想听听你的看法',
    '跟我们说说你的职业规划',
    '你来讲',
    '描述你的日常工作',
    '用三句话概括一下你自己',
    '我们聊聊你上一家公司',
    '告诉我你的期望薪资',
    '展开讲讲',
    '针对我们这个岗位说一下你的优势',
    '你帮我们分析一下这个问题',
    '我问一下你们的交付周期',
    'Walk us through your resume',
    'Please describe your ideal job',
    "I'd like to know more about your experience",
    'I want you to explain the design',
    "Let's talk about your last job",
    'Explain the difference between TCP and UDP',
  ]);
});

test('isQuestion：带问号一律算提问', () => {
  check(true, ['我先介绍一下我们团队？', 'That is what we did last year?', '好的?']);
});

// 规则写好之后才拿来验证的口语句子，尽量接近转写结果（没有标点、句子偏长）
test('isQuestion：长句和口语', () => {
  check(true, [
    '那我们先从自我介绍开始吧',
    '你先做个自我介绍',
    '好那接下来你介绍一下你在上家公司的主要工作内容',
    '嗯我看了一下你们的方案我想问一下这个接口是怎么设计的',
    '你说你们做过类似的项目，具体是哪家客户',
    '帮我们梳理一下整个流程',
    '为什么我们看到的数据不一样',
    '如果我们现在签合同什么时候能开始',
    "What's your biggest weakness",
    'Any questions for me',
    'your resume says you led a team how big was it',
    "I don't understand why you need three months",
  ]);
  check(false, [
    '我们几个人都觉得不错',
    '怎么说我都不同意',
    '他问我什么时候有空',
    '具体怎么收费我们稍后再沟通',
    '我们已经跟客户确认过什么时候上线了',
    '那就先这样后面有什么进展再联系',
    '那我先给你们看一下我们做的东西',
    '如果你想了解更多可以看文档',
    'I will let you know when it is ready',
    'We decided how to split the work',
    'the reason why we left is simple',
    'Whatever works for you',
  ]);
});

test('isQuestion：带"我"的提问和自述', () => {
  check(true, [
    '我们之前说过的那个需求什么时候能好',
    '我想看看能不能便宜点',
    '我想看看这个多少钱',
    '我们说过的折扣还有多少',
    '我之前讲过的那个问题怎么解决',
    '我们讨论过的价格还能不能再降',
    '我说的这个场景你们怎么支持',
    '我还是没明白这个收费是怎么算的',
    '大概几个月后能上线',
    '最晚几号前要交材料',
  ]);
  check(false, [
    '我们几个月前就开始了',
    '我们几年前做过类似的',
    '我讲过为什么这么设计',
    '我们看一下是不是配置错了',
    '我们说过的话都算数',
    '我想看看风景',
  ]);
});
