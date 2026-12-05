import type { PromptTable } from "./table.ts";

export const zhHans: PromptTable = {
  core: {
    unlock: { title: "解锁钱包", description: "验证身份以解锁钱包" },
    create: { title: "保护钱包", description: "验证身份以用本设备保护钱包" },
    "export-mnemonic": { title: "导出助记词", description: "验证身份以显示助记词" },
    "export-private-key": { title: "导出私钥", description: "验证身份以导出私钥" },
    "delete-wallet": { title: "删除钱包", description: "验证身份以从本设备删除此钱包" },
    "remove-private-key": { title: "删除密钥", description: "验证身份以删除此密钥" },
    backup: { title: "开启云备份", description: "验证身份以开启云备份" },
    "disable-backup": { title: "关闭云备份", description: "验证身份以关闭云备份" },
    "manage-factors": { title: "管理解锁方式", description: "验证身份以更改钱包的解锁方式" },
    "app-lock": { title: "应用锁", description: "验证身份以更改应用锁" },
    "enable-blind-signing": {
      title: "允许盲签",
      description: "验证身份以允许签署钱包无法显示内容的请求",
    },
    "disable-blind-signing": {
      title: "关闭盲签",
      description: "验证身份以停止签署钱包无法显示内容的请求",
    },
    reset: {
      title: "重置钱包",
      description: "验证设备所有者身份以删除本设备上的全部钱包数据",
    },
  },
  card: {
    "card-change-access": (cards) => ({
      title: "更改卡片访问码",
      description: `验证身份以更改卡 ${cards} 的访问码`,
    }),
    "card-erase": (cards) => ({
      title: "擦除卡上的钱包",
      description: `验证身份以擦除卡 ${cards} 上的钱包`,
    }),
    "card-create": (cards) => ({
      title: "创建卡钱包",
      description: `验证身份以将钱包移入卡 ${cards}`,
    }),
    "card-transfer": (cards) => ({
      title: "写入成员卡",
      description: `验证身份以把钱包写入卡 ${cards}`,
    }),
    "card-reseal": (cards) => ({
      title: "重写卡访问码",
      description: `验证身份以给卡 ${cards} 设置新的访问码`,
    }),
    "card-forget-access": (cards) => ({
      title: "遗忘卡访问码",
      description: `验证身份以删除卡 ${cards} 已保存的访问码`,
    }),
    "card-add": () => ({
      title: "添加卡钱包",
      description: "验证身份以将卡上的钱包添加到此设备",
    }),
  },
  hardware: {
    "hardware-pair": (device) => ({
      title: `配对 ${device}`,
      description: `验证身份以配对这台 ${device}——其公开密钥将记录在此设备上`,
    }),
    "hardware-accounts": (device, g) => ({
      title: `获取 ${device} 密钥`,
      description: `验证身份以从这台 ${device} 获取账户 ${g} 的公开密钥`,
    }),
  },
  exportAccount: {
    title: "连接观察钱包",
    share: (g) => `共享账户 ${g} 的公开密钥——绝不包含私钥`,
    unconfirmed: (path) => `⚠ 未在设备上确认——请先在设备上核对该账户的地址：${path}`,
    evmAccount: (path) => `EVM：本钱包所有账户的地址（${path}）`,
    leaf: (family, g, path) => `${family} 账户 ${g} 的地址（${path}）`,
    btcAccount: (template, network, g, path) =>
      `${network} ${template}：账户 ${g} 的全部地址（${path}）`,
    btcTemplate: {
      "btc.bip44": "传统（BIP-44）",
      "btc.bip49": "兼容隔离见证（BIP-49）",
      "btc.bip84": "原生隔离见证（BIP-84）",
      "btc.bip86": "Taproot（BIP-86）",
    },
  },
  backupPassword: {
    choose: "选择云备份密码",
    again: "再次输入密码",
    mismatch: "两次输入的密码不一致——选择云备份密码",
    short: "密码至少 12 个字符——选择云备份密码",
    enter: "输入云备份密码",
  },
  backupCredentialName: "云备份密钥",
  sessionApprovalCode: (code) => `在下方输入 ${code} 以批准以上限额`,
  chain: {
    titles: {
      transfer: "确认转账",
      approve: "确认授权",
      "contract-call": "确认合约调用",
      swap: "确认兑换",
      message: "确认签名",
      authorization: "确认账户授权",
      batch: "确认批量交易",
      stake: "确认质押",
      bridge: "确认跨链",
      payout: "确认出金",
    },
    blindTitle: "确认盲签",
    blindBytes: "钱包无法显示签署的内容。仅在完全信任该应用时签署。",
    textHazard: {
      "digest-length": "这条 32 字节的消息可能是哈希：签署它可能授权该哈希所承诺的任何内容",
      "hidden-characters":
        "文本含有隐藏或改变显示顺序的字符（显示为 �）；你看到的可能与签署的内容不同",
      "encoded-bytes": "文本是原始字节的编码；钱包无法看到它们授权的内容",
    },
    bytesData: (hex) => `数据 ${hex}`,
    bytesLength: (bytes) => `${bytes} 字节`,
    otherOutflows: "可能还有其他转出",
    unverifiedEffects: "钱包无法核实此调用会做什么",
    externalInputs: "包含其他签名者的输入；无法核实手续费",
    solanaPrograms: (ids) => `钱包无法解码的程序调用：${ids}`,
    solanaProgramsWarning: "这些程序可以转移本交易涉及账户中的资产",
    solanaLookupTable: "提示点名的账户来自地址查找表，本设备无法核实其身份",
    programAuthority: (program, sol) =>
      sol
        ? `程序 ${program} 获得本账户的签名：可以转走本账户的全部 SOL`
        : `程序 ${program} 获得本账户的签名`,
    programAuthorityAccounts: (program, items) =>
      `程序 ${program} 可以以本账户的权限操作：${items.join("；")}`,
    programAuthorityYours: (symbol, address) => `你的 ${symbol} 账户 ${address}`,
    programAuthorityMaybeYours: (address) => `${address}（可能属于你）`,
    programAuthorityUnbounded: (program) =>
      `程序 ${program} 获得本账户的签名，并可操作钱包无法列出的账户`,
    tokenFunction: (symbol, address) => `代币 ${symbol} ${address} 的未知函数，可能转走该代币`,
    accountCode: "以本账户的全部权限执行其自身代码",
    callContract: (address, selector) => `调用合约 ${address}，函数 ${selector}`,
    deployContract: (address) => `部署合约 ${address}`,
    signInTitle: "确认登录",
    signInTo: (domain) => `登录 ${domain}`,
    signInAccount: (address) => `账户 ${address}`,
    signInUri: (uri) => `地址 ${uri}`,
    signInMalformed: "内容像登录请求，但格式不合规",
    messageHeading: "消息：",
    omitted: (count) => `… 还有 ${count} 个字符未显示`,
    typedApp: (name) => `应用：${name}`,
    typedContract: (address) => `验证合约 ${address}`,
    typedType: (name) => `类型：${name}`,
    typedUnverified: "钱包无法核实此签名授权的内容",
    typedField: (path, value) => `${path} = ${value}`,
    typedCommitment: "它签署了哈希或原始字节；钱包无法看到它们所承诺的内容",
    typedVariant: "钱包认识这类签名，但不认识这种形式；它可能授权转移资产",
    typedOversize: "此类型数据过大，无法完整显示",
    orderGive: (amount) => `付出 ${amount}`,
    orderReceive: (recipient, amount) => `${recipient} 收到 ${amount}`,
    anyTokenOf: (token) => `${token} 中的任意代币`,
    tokenInSet: (token, root) => `${token} 中 Merkle 根 ${root} 所列的代币`,
    zoneRestriction: (zone) => `区域合约 ${zone} 可限制或取消此订单`,
    moreItems: (count) => `… 还有 ${count} 项未显示`,
    moreLines: (count) => `… 还有 ${count} 行未显示`,
    orderHeader: (name, maker) => `${name} 订单，挂单方 ${maker}`,
    orderGiveAtMost: (amount) => `最多付出 ${amount}`,
    orderReceiveAtLeast: (recipient, amount) => `${recipient} 至少收到 ${amount}`,
    orderExpiry: (date) => `有效期至 ${date}（UTC）`,
    orderNoExpiry: "无到期时间",
    orderPartialFill: "可按同一价格分批成交",
    orderAllowedSender: (suffix) => `只有地址以 ${suffix} 结尾的吃单方可以成交`,
    orderExclusiveFiller: (filler) => `${filler} 拥有优先成交的独占权`,
    safeTransaction: (safe, nonce) => `Safe ${safe} 的第 ${nonce} 笔交易`,
    safeDelegatecall: (target) => `以 Safe 的全部权限执行 ${target} 的代码（delegatecall）`,
    safeRefund: (receiver, amount, price) =>
      `向 ${receiver ?? "执行者"} 支付 gas 退款：最多 ${amount}，另按每单位 gas ${price} 支付调用开销`,
    send: (amount, to) => `发送 ${amount} 到 ${to}`,
    sendTokenAccount: (amount, tokenAccount, to) =>
      `从代币账户 ${tokenAccount} 发送 ${amount} 个最小单位到 ${to}`,
    sendToOwner: (amount, owner, tokenAccount) =>
      `发送 ${amount} 到 ${owner}（代币账户 ${tokenAccount}）`,
    sendOwnUnusual: (amount, to, path) =>
      `发送 ${amount} 到非常规路径 ${path} 上你自己的地址 ${to}`,
    burn: (amount) => `销毁 ${amount}：转入无法花费的输出，永久丢失`,
    burnTokenAccount: (amount, account) => `从代币账户 ${account} 销毁 ${amount}，永久消失`,
    allow: (spender, amount) => `授权 ${spender} 使用 ${amount}`,
    unlimited: (asset) => `无限额度的 ${asset}`,
    revoke: (spender, asset) => `撤销 ${spender} 对 ${asset} 的授权`,
    increase: (spender, amount) => `授权 ${spender} 再使用 ${amount}`,
    decrease: (spender, amount) => `减少 ${spender} 的授权额度 ${amount}`,
    takeOnce: (spender, amount) => `授权 ${spender} 一次性转走 ${amount}`,
    viaPermit2: " 经 Permit2",
    viaAllowanceHolder: " 经 AllowanceHolder",
    receiveMin: (amount, to) => `至少收到 ${amount}，收款地址 ${to}`,
    platformFee: (bps, account) => `Jupiter 平台费 ${bps} bps，付至代币账户 ${account}`,
    settlerFee: (bps, asset, recipient) => `0x 手续费：${asset} 的 ${bps} bps，付至 ${recipient}`,
    receiveMinTokenAccount: (amount, tokenAccount) =>
      `至少收到 ${amount} 个代币账户 ${tokenAccount} 所持代币的基本单位`,
    hyperliquidDeposit: (amount, dex, recipient) =>
      `向你的 Hyperliquid ${dex === "perps" ? "永续" : "现货"}账户 ${recipient} 存入 ${amount}`,
    hyperliquidFee: (amount) => `Circle 手续费至多 ${amount}`,
    until: (date) => ` 至 ${date}（UTC）`,
    operatorAllow: (spender, asset) => `授权 ${spender} 转走 ${asset} 的全部代币`,
    operatorRevoke: (spender, asset) => `撤销 ${spender} 对 ${asset} 全部代币的授权`,
    maxFee: (fee) => `最高手续费 ${fee}`,
    feeUnknown: "手续费未知",
    networkLine: (label) => `网络：${label}`,
    unknownEvmChain: (chainId) => `EVM 链 ${chainId}`,
    unverifiedToken: (amount, asset) => `${amount} 个最小单位（未验证代币 ${asset}）`,
    warnings: {
      "stake-lockup": () => "该质押账户已锁定：锁定期结束前资金无法转出",
      "sighash-single-anyonecanpay": () => "已签输入只绑定同序号输出，交易其余部分可被改动",
      "permit2-witness": () => "此许可附带附加条款（witness）",
      "delegation-replaced": (message) => message,
      "token-2022-transfer-fee": (message) => message,
      "token-2022-extension": (message) => message,
      "fiat24-internal-account": (message) =>
        `Fiat24 账户 #${message} 是只有发行方能开设的账户（首位为 9），不是客户账户——这不是向个人付款`,
      "fiat24-card-pull": () =>
        "Fiat24 卡合约可以在发行方授权卡支付时随时按此额度扣款，无需再询问你",
      "fiat24-unlimited-approval": (role) =>
        `危险：无限额度授权允许 Fiat24 ${role === "card" ? "卡" : "充值与兑换"}合约转走你此代币的全部余额`,
      "fiat24-issuer-rate": () => "交易执行时由 Fiat24 设定汇率；没有保证你会收到的最低额度",
      "fiat24-exact-out-unbounded": () => "你的支付仅以你对 Fiat24 充值与兑换合约的授权额度为上限",
      "fiat24-payee-offchain": () =>
        "Fiat24 在链下为该收款人选择收款银行账户；钱包无法核实谁收到出金",
      "fiat24-swap-quote": () => "到 USDC 的兑换在交易内部定价；你没有设置滑点上限",
      "fiat24-account-link": () => "开通账户会将此地址与你向 Fiat24 验证的身份永久关联",
      "fiat24-account-move": (message) =>
        `危险：这将转移 Fiat24 账户 ${message} 的控制权——包括其中的资金与已验证身份`,
      "fiat24-account-burn": () =>
        "开通账户会按 Fiat24 为此账号设定的价格燃烧 F24——最多为你对 Fiat24 账户合约的 F24 授权额度",
      "unusual-own-output": () => "转入非常规路径上你自己的地址的资金可能不会显示在此钱包中",
      "unconfirmed-signer-output": (message) =>
        `危险：设备从未确认 ${message} 背后的密钥——它可能不属于你。向它发送前，请先在设备上核对该账户的地址`,
    },
    bridgeLine: (network, amount, to, deadline, refundTo) =>
      `跨链到 ${network}：至少收到 ${amount}，收款地址 ${to}；${deadline}（UTC）前未成交则退回 ${refundTo}`,
    delegateTo: (name, version) => `将此账户委托给 ${name} v${version}；该合约可代其执行调用`,
    revokeDelegation: "撤销此账户的合约委托",
    stakeRole: { staker: "质押", withdrawer: "提取" },
    stakeAuthority: (account, role, authority) =>
      `将质押账户 ${account} 的${role}权限交给 ${authority}`,
    hlChain: { Mainnet: "Hyperliquid 主网", Testnet: "Hyperliquid 测试网" },
    hlUsdSend: (amount, destination) => `在 Hyperliquid 上发送 ${amount} USDC 到 ${destination}`,
    hlWithdraw: (amount, destination) =>
      `经 Hyperliquid 跨链桥提现 ${amount} USDC 到 ${destination}`,
    hlWithdrawFee: "Hyperliquid 会收取提现手续费",
    hlSpotSend: (amount, token, destination) =>
      `在 Hyperliquid 上发送 ${amount} 代币 ${token} 到 ${destination}`,
    hlTokenId: "钱包无法核实代币名称，请核对其 id",
    hlClassTransfer: (amount, toPerp) =>
      toPerp
        ? `将 ${amount} USDC 从 Hyperliquid 现货账户转入永续账户`
        : `将 ${amount} USDC 从 Hyperliquid 永续账户转入现货账户`,
    hlDex: (dex) => (dex === "" ? "永续账户" : dex === "spot" ? "现货账户" : `DEX ${dex}`),
    hlSendAsset: (amount, token, sourceDex, destination, destinationDex) =>
      `发送 ${amount} 代币 ${token}：从${sourceDex}到 ${destination} 的${destinationDex}`,
    hlSubAccount: (address) => `来自子账户 ${address}`,
    hlStakeDeposit: (hype) => `将 ${hype} HYPE 从现货账户转入质押账户`,
    hlStakeWithdraw: (hype) =>
      `将 ${hype} HYPE 从质押账户转回现货账户，经 Hyperliquid 的 7 天解除质押队列后到账`,
    hlDelegate: (hype, validator) => `将 ${hype} HYPE 委托给验证者 ${validator}`,
    hlUndelegate: (hype, validator) => `从验证者 ${validator} 取消委托 ${hype} HYPE`,
    hlApproveAgent: (agent, name) =>
      name === undefined ? `授权代理 ${agent}（未命名）` : `授权代理 ${agent}，名称“${name}”`,
    hlAgentExpiry: (date) => `有效期至 ${date}（UTC）`,
    hlAgentNoExpiry: "名称中没有有效期：适用 Hyperliquid 的默认期限",
    hlAgentHeld: "代理密钥由本钱包持有",
    hlAgentNotHeld: "代理密钥不在本钱包中：持有者可以替此账户交易",
    hlAgentPowers:
      "该代理无需你确认即可替此账户及其子账户交易，并在 Hyperliquid 内转移资金（包括存入金库）；它不能提现或向其他账户转账。",
    hlBuilderFee: (builder, rate) => `允许 builder ${builder} 对每笔订单收取最多 ${rate} 的费用`,
    pmOrderTitle: "确认订单",
    pmExchange: (name, address) => `Polymarket ${name} ${address}`,
    pmProxyFunds: (maker) => `资金来自你的 Polymarket 代理钱包 ${maker}`,
    pmSafeFunds: (maker) => `资金来自你的 Polymarket Safe ${maker}`,
    pmDepositFunds: (maker) => `资金来自存款钱包 ${maker}；只有其所有者的签名才能使此订单生效`,
    pmBuyShares: (shares, tokenId) => `买入至少 ${shares} 份结果代币 ${tokenId}`,
    pmPayMax: (pusd, price) => `最多支付 ${pusd} pUSD（价格 ${price} pUSD/份）`,
    pmSellShares: (shares, tokenId) => `卖出 ${shares} 份结果代币 ${tokenId}`,
    pmReceiveMin: (pusd, price) => `扣费前至少收到 ${pusd} pUSD（价格 ${price} pUSD/份）`,
    pmFeeSetAtMatch: "交易手续费由 Polymarket 在撮合时设定；此签名不限制其金额",
    pmBuilder: (hex) => `Builder 代码 ${hex}`,
    pmMetadata: (hex) => `订单元数据 ${hex}`,
    pmAuthFor: (address) => `为 ${address} 创建或派生 Polymarket API 凭证`,
    pmAuthTime: (date) => `时间 ${date}（UTC）`,
    pmAuthNonce: (nonce) => `凭证序号 ${nonce}`,
    pmAuthScope: "凭证用于验证撤单等账户请求；每笔订单仍需你的签名",
    pmBatchHeader: (wallet, nonce, deadline) =>
      `Polymarket 存款钱包 ${wallet} 的第 ${nonce} 批调用，有效期至 ${deadline}（UTC）`,
    pmReceiveAt: (amount, to, recipient) =>
      `在 ${to}${recipient === "self" ? "（本钱包）" : recipient === "signer" ? "（你的账户）" : ""}收到 ${amount}`,
    pmRedeemWhole: (system, conditionId) =>
      `赎回你在 Polymarket ${system} 条件市场 ${conditionId} 的结果 0 与结果 1 的全部余额`,
    pmRedeemShares: (shares, outcome, system, conditionId) =>
      `赎回 Polymarket ${system} 条件市场 ${conditionId} 结果 ${outcome} 的 ${shares} 份`,
    pmRedeemPayout: "pUSD 赔付金额由市场的链上决议决定，支付到本钱包；此签名不固定其金额",
    pmMergeShares: (amount, system, conditionId) =>
      `将 Polymarket ${system} 条件市场 ${conditionId} 的结果 0 与结果 1 各 ${amount} 份合并为 ${amount} pUSD，支付到本钱包`,
    polymarketFunction:
      "钱包无法描述此 Polymarket 调用：Polymarket 抵押通道、抵押适配器或 V2 Router 的未识别函数或不合规参数",
    stakeCreate: (account, amount) => `创建质押账户 ${account}，存入 ${amount}`,
    stakeDelegate: (account, validator) => `委托质押账户 ${account} 给验证者 ${validator}`,
    stakeDeactivate: (account) => `解除质押 ${account}`,
    stakeWithdraw: (amount, account, to) => `从 ${account} 提取 ${amount} 到 ${to}`,
    stakeSplit: (amount, account, to) => `从质押账户 ${account} 拆分 ${amount} 到 ${to}`,
    lidoSubmit: (amount, receive) => `通过 Lido 质押 ${amount}，收到约 ${receive}`,
    lidoRequest: (amount, owner) => `申请提取 ${amount}，提款凭证归 ${owner}`,
    lidoClaim: (ids) => `领取 Lido 提款 ${ids}`,
    tronFreeze: (amount, resource) => `质押 ${amount} 获取${resource}`,
    tronUnfreeze: (amount, resource) => `解除质押${resource}的 ${amount}，网络等待期结束后可提取`,
    tronDelegateResource: (resource, amount, receiver, lock) =>
      `将 ${amount} 质押产生的${resource}代理给 ${receiver}${lock}`,
    tronLockDefault: "，锁定默认的 86400 个区块（约 72 小时）",
    tronLock: (blocks, hours) => `，锁定 ${blocks} 个区块（约 ${hours} 小时）`,
    tronUndelegateResource: (resource, amount, receiver) =>
      `收回代理给 ${receiver} 的 ${amount} 质押所产生的${resource}`,
    tronWithdrawUnfrozen: "提取所有等待期已结束的解除质押 TRX",
    tronCancelUnfreeze: "取消所有未完成的解除质押（重新质押），并提取已到期的部分",
    tronClaimRewards: "领取投票奖励到本账户",
    tronVoteHeader: "以下列投票替换本账户当前的全部投票：",
    tronVote: (count, witness) => `为超级代表 ${witness} 投 ${count} 票`,
    tronTakeover: (addresses) =>
      `账户接管：此交易把本账户的控制权交给 ${addresses.join("、")}，持有这些密钥的人可以转走全部资产。`,
    tronContract: (name) => `钱包不支持 TRON 合约类型 ${name}，无法显示它的作用`,
    tronField: "交易含有钱包无法显示的字段",
    tronPermissionKind: { owner: "所有者", witness: "见证人", active: "活跃" },
    tronPermission: (kind, name, threshold, keys, operations) =>
      `${kind}权限「${name}」：阈值 ${threshold}；密钥 ${keys.map((k) => `${k.address}（权重 ${k.weight}）`).join("、")}${operations === undefined ? "" : operations.length === 0 ? "；不允许任何交易" : `；允许 ${operations.join("、")}`}`,
    tronPermissionId: (id) => `以本账户的权限 ${id} 签署`,
    memoHeading: "备注：",
    memoData: (hex) => `备注数据 ${hex}`,
    memoLength: (n) => `备注 ${n} 字节`,
    tronExpires: (datetime) => `${datetime}（UTC）后失效`,
    tronFeeLimit: (fee) => `能量费上限 ${fee}；另可能扣除带宽费`,
    tronBandwidthFee: "可能扣除带宽费或账户激活费",
    tronResource: { bandwidth: "带宽", energy: "能量", "tron-power": "TRON Power" },
    authAnyone: "任何持有此签名的人都可以提交这笔转账",
    authOnlyRecipient: (to) => `只有 ${to} 可以提交这笔转账`,
    authWindow: (after, before) =>
      after !== undefined && before !== undefined
        ? `${after} 之后、${before} 之前有效（UTC）`
        : before === undefined
          ? after === undefined
            ? "无到期时间"
            : `${after} 之后有效（UTC），无到期时间`
          : `${before} 之前有效（UTC）`,
    authCancel: (nonce) => `取消未使用的转账授权 ${nonce}；不转移资金`,
    morphoGrant: (x) =>
      `允许 ${x} 管理你在 Morpho 的仓位：它可以提走你存入的资产和抵押品，并以你的抵押品借款，资金可转到任何地址`,
    morphoRevoke: (x) => `撤销 ${x} 管理你 Morpho 仓位的权限`,
    aaveCredit: (x, amount) =>
      `允许 ${x} 以你的 Aave 信用借入最多 ${amount}：债务由你承担，以你的抵押品担保`,
    aaveRevoke: (x, asset) => `撤销 ${x} 在 Aave 借入 ${asset} 的额度`,
    authorityUnverified: (c) => `钱包不认识合约 ${c}；它可能授予其他权限`,
    snapshotAlias: (x) => `允许 ${x} 以你的身份在 Snapshot 投票、发起提案和执行其他操作`,
    signatureDeadline: (date) => `此签名在 ${date}（UTC）前可被使用`,
    fcAddKey: (key, fid) =>
      `向你的 Farcaster 账户添加签名密钥 ${key}（应用 fid ${fid} 请求）；在你移除前，它可以以你的身份发帖、点赞和关注`,
    fcKeyRequest: (fid, key) => `以应用 fid ${fid} 的身份为 Farcaster 用户请求签名密钥 ${key}`,
    fiat24SendToAccount: (amount, account) =>
      `发送 ${amount} 到 Fiat24 账户 #${account}（收款人是交易执行时该账户的持有者）`,
    fiat24Spender: { card: "（Fiat24 卡）", deposit: "（Fiat24 充值与兑换）" },
    fiat24Function:
      "钱包无法描述此 Fiat24 调用：Fiat24 合约的未识别函数，或发送到其他合约或网络的 Fiat24 函数",
    fiat24ReceiveAtRate: (symbol) => `按交易执行时 Fiat24 设定的汇率收到 ${symbol}——没有最低到手额`,
    fiat24ExactOut: (amount, pay) => `收到 ${amount}；按 Fiat24 设定的汇率支付 ${pay}`,
    fiat24Payout: (amount) => `以银行转账出金 ${amount} 给 Fiat24 收款人`,
    fiat24PayoutPayee: (payee) => `Fiat24 收款人 ${payee}`,
    fiat24PayoutPurpose: (purposeId) => `用途 ${purposeId}`,
    fiat24PayoutReference: (ref) => `Fiat24 参考 ${ref}`,
    fiat24OpenAccount: (account) => `为此地址开通 Fiat24 账户 #${account}`,
    fiat24Grant:
      "这是一条 Fiat24 账户访问授权：过期前，任何持有此签名的人都能读取你的资料和卡信息，并修改卡、收款人和你的邮箱。钱包只对自行构造的授权签名。",
    fiat24SessionTitle: "授权访问 Fiat24 账户",
    fiat24SessionBearer: (date) => `对签名地址的 Fiat24 账户的持有人授权，有效期至 ${date}（UTC）`,
    fiat24SessionPower:
      "在此之前，任何持有此签名的人都能读取你的 Fiat24 资料和联系方式、查看你的卡信息、创建和修改卡与收款人，以及修改你的邮箱——银行卡一次性验证码的送达渠道",
    fiat24SessionSigns: (message) => `签名消息：${message}`,
    clearApproval: (asset, id) => `清除 ${asset} #${id} 的单个授权`,
    delegateRevoked: (account) => `撤销代币账户 ${account} 的代理授权`,
  },
  spark: {
    titles: {
      transfer: "确认 Spark 转账",
      lightning: "确认闪电付款",
      exit: "确认提取到链上",
      onchain: "确认链上发送",
      token: "确认代币转账",
    },
    send: (sats, to) => `发送 ${sats} sats 到 ${to}`,
    pay: (sats, hash) => `支付 ${sats} sats，付款哈希 ${hash}`,
    payOpen: (hash) => `支付闪电发票，付款哈希 ${hash}`,
    withdraw: (sats, address) => `提取 ${sats} sats 到 ${address}`,
    maxFee: (maxFee) => `最高手续费 ${maxFee} sats`,
    sendToken: (amount, token, to) => `发送 ${amount} 个代币 ${token} 到 ${to}`,
  },
  device: {
    clear: "设备将完整显示请求内容，请在设备上核对",
    blind: "设备无法显示此请求的完整内容，属于盲签",
  },
  cardText: {
    opName: {
      status: "卡片状态",
      add: "添加卡片",
      accounts: "读取账户",
      health: "卡片检查",
      "change-access": "修改访问码",
      erase: "抹掉卡片",
      create: "创建卡钱包",
      transfer: "迁入卡钱包",
      reseal: "重写访问码",
      sign: "签名",
    },
    tapRetry: (name) => `${name} — 再次贴卡以继续`,
    tapRetryCard: (name, card) => `${name} — 再次贴卡片 ${card} 以继续`,
    tapHold: (name) => `${name} — 将 qntx 卡片贴近读卡器`,
    tapHoldCard: (name, card) => `${name} — 将卡片 ${card} 贴近读卡器`,
    accessCode: "输入这张卡的访问码",
    accessCodeCard: (card) => `输入卡片 ${card} 的访问码`,
    lastAttempt: (base) => `${base} — 最后一次机会，输错会抹掉这张卡`,
    attemptsLeft: (base, remaining) => `${base} — 还剩 ${remaining} 次`,
    newAccessCode: "设置新的访问码（8–64 个可打印字符；6–7 位需要再次输入确认）",
    confirmShort: "访问码较短 — 再次输入以确认",
    confirmAgain: "再次输入新的访问码",
    shortId: "输入卡片上印的短 ID",
    signAny: "贴一张 qntx 卡以签名",
    signCard: (card) => `贴卡片 ${card} 以签名`,
    tampered: "这张卡上有人在别处试过访问码",
    unchanged: "访问码未更改 — 旧访问码仍然有效",
  },
  hyperliquidAgent: {
    title: "批准 Hyperliquid 代理",
    agent: (name, scope) => `Hyperliquid 交易代理 "${name}"（${scope}）`,
    validUntil: (day) => `有效期至 ${day}`,
    budget: (notional) => `买入预算：${notional}（买单价格 × 数量之和，按各市场报价币计）`,
    leverage: (max) => `最大杠杆：${max}x`,
    capPerp: "最大数量，买与卖——永续：",
    capSpot: "最大数量，买与卖——现货：",
    sells: "卖单可按交易所接受的任意价格成交",
    remaining: (left) => `剩余买入预算：${left}`,
  },
};
