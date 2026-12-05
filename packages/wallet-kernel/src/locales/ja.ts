import type { PromptTable } from "./table.ts";

export const ja: PromptTable = {
  core: {
    unlock: {
      title: "ウォレットのロック解除",
      description: "本人確認してウォレットのロックを解除します",
    },
    create: {
      title: "ウォレットの保護",
      description: "本人確認して、このデバイスでウォレットを保護します",
    },
    "export-mnemonic": {
      title: "リカバリーフレーズのエクスポート",
      description: "本人確認してリカバリーフレーズを表示します",
    },
    "export-private-key": {
      title: "秘密鍵のエクスポート",
      description: "本人確認して秘密鍵をエクスポートします",
    },
    "delete-wallet": {
      title: "ウォレットの削除",
      description: "本人確認して、このデバイスからこのウォレットを削除します",
    },
    "remove-private-key": {
      title: "鍵の削除",
      description: "本人確認してこの鍵を削除します",
    },
    backup: {
      title: "クラウドバックアップをオン",
      description: "本人確認してクラウドバックアップをオンにします",
    },
    "disable-backup": {
      title: "クラウドバックアップをオフ",
      description: "本人確認してクラウドバックアップをオフにします",
    },
    "manage-factors": {
      title: "ロック解除方法の管理",
      description: "本人確認してウォレットのロック解除方法を変更します",
    },
    "app-lock": {
      title: "アプリロック",
      description: "本人確認してアプリロックを変更します",
    },
    "enable-blind-signing": {
      title: "ブラインド署名を許可",
      description: "本人確認して、ウォレットが内容を表示できないリクエストへの署名を許可します",
    },
    "disable-blind-signing": {
      title: "ブラインド署名をオフ",
      description: "本人確認して、ウォレットが表示できないリクエストへの署名を停止します",
    },
    reset: {
      title: "ウォレットのリセット",
      description:
        "このデバイスの所有者であることを確認し、デバイス上のウォレットデータをすべて消去します",
    },
  },
  card: {
    "card-change-access": (cards) => ({
      title: "カードのアクセスコードを変更",
      description: `本人確認して ${cards} のアクセスコードを変更します`,
    }),
    "card-erase": (cards) => ({
      title: "カードのウォレットを消去",
      description: `本人確認して ${cards} のウォレットを消去します`,
    }),
    "card-create": (cards) => ({
      title: "カードウォレットの作成",
      description: `本人確認してウォレットを ${cards} に移します`,
    }),
    "card-transfer": (cards) => ({
      title: "メンバーカードへの書き込み",
      description: `本人確認してウォレットを ${cards} に書き込みます`,
    }),
    "card-reseal": (cards) => ({
      title: "カードの再封印",
      description: `本人確認して ${cards} に新しいアクセスコードを設定します`,
    }),
    "card-forget-access": (cards) => ({
      title: "カードのアクセスコードを削除",
      description: `本人確認して、保存済みの ${cards} のアクセスコードを削除します`,
    }),
    "card-add": () => ({
      title: "カードウォレットの追加",
      description: "本人確認して、カードのウォレットをこのデバイスに追加します",
    }),
  },
  hardware: {
    "hardware-pair": (device) => ({
      title: `${device} のペアリング`,
      description: `本人確認してこの ${device} とペアリングします — 公開鍵がこのデバイスに固定されます`,
    }),
    "hardware-accounts": (device, g) => ({
      title: `${device} の鍵を取得`,
      description: `本人確認して、この ${device} からアカウント ${g} の公開鍵を取得します`,
    }),
  },
  exportAccount: {
    title: "閲覧専用ウォレットの接続",
    share: (g) => `アカウント ${g} の公開鍵を共有 — 秘密鍵は決して含まれません`,
    unconfirmed: (path) =>
      `⚠ デバイスで未確認 — 先にデバイスでこのアカウントのアドレスを確認してください：${path}`,
    evmAccount: (path) => `EVM：このウォレットの全アカウントのアドレス（${path}）`,
    leaf: (family, g, path) => `アカウント ${g} の ${family} アドレス（${path}）`,
    btcAccount: (template, network, g, path) =>
      `${network} の Bitcoin ${template}：アカウント ${g} のすべてのアドレス（${path}）`,
    btcTemplate: {
      "btc.bip44": "レガシー（BIP-44）",
      "btc.bip49": "ラップド SegWit（BIP-49）",
      "btc.bip84": "ネイティブ SegWit（BIP-84）",
      "btc.bip86": "Taproot（BIP-86）",
    },
  },
  backupPassword: {
    choose: "クラウドバックアップのパスワードを設定",
    again: "パスワードをもう一度入力",
    mismatch: "パスワードが一致しません — クラウドバックアップのパスワードを設定",
    short: "12 文字以上にしてください — クラウドバックアップのパスワードを設定",
    enter: "クラウドバックアップのパスワードを入力",
  },
  backupCredentialName: "クラウドバックアップキー",
  sessionApprovalCode: (code) => `これらの上限を承認するには、下に ${code} を入力してください`,
  chain: {
    titles: {
      transfer: "送金の確認",
      approve: "承認の確認",
      "contract-call": "コントラクト呼び出しの確認",
      swap: "スワップの確認",
      message: "署名の確認",
      authorization: "アカウント権限付与の確認",
      batch: "一括トランザクションの確認",
      stake: "ステーキングの確認",
      bridge: "ブリッジの確認",
      payout: "支払いの確認",
    },
    blindTitle: "ブラインド署名の確認",
    blindBytes:
      "ウォレットは署名内容を表示できません。アプリを完全に信頼できる場合にのみ署名してください。",
    textHazard: {
      "digest-length":
        "この 32 バイトのメッセージはハッシュの可能性があります。署名すると、そのハッシュが示す内容を何でも承認するおそれがあります",
      "hidden-characters":
        "このテキストには非表示文字や表示順序を変える文字（� と表示）が含まれています。表示内容と署名内容が異なる可能性があります",
      "encoded-bytes":
        "このテキストは生のバイト列をエンコードしたものです。ウォレットはそれが何を承認するか確認できません",
    },
    bytesData: (hex) => `データ ${hex}`,
    bytesLength: (bytes) => `${bytes} バイト`,
    otherOutflows: "他にも資産の流出がある可能性があります",
    unverifiedEffects: "ウォレットはこの呼び出しの動作を検証できません",
    externalInputs: "他の署名者の入力を含みます。手数料は検証できません",
    solanaPrograms: (ids) => `ウォレットが解読できないプログラム呼び出し：${ids}`,
    solanaProgramsWarning:
      "これらのプログラムは、このトランザクションのアカウントから資産を移動できます",
    solanaLookupTable:
      "このプロンプトに表示されるアカウントは、デバイスが検証できないアドレスルックアップテーブルから読み込まれます",
    programAuthority: (program, sol) =>
      sol
        ? `プログラム ${program} がこのアカウントの署名を受け取ります：このアカウントの SOL をすべて移動できます`
        : `プログラム ${program} がこのアカウントの署名を受け取ります`,
    programAuthorityAccounts: (program, items) =>
      `プログラム ${program} はこのアカウントの権限で次を操作できます：${items.join("；")}`,
    programAuthorityYours: (symbol, address) => `あなたの ${symbol} アカウント ${address}`,
    programAuthorityMaybeYours: (address) => `${address}（あなたのものの可能性あり）`,
    programAuthorityUnbounded: (program) =>
      `プログラム ${program} がこのアカウントの署名を受け取り、ウォレットが列挙できないアカウントにも作用できます`,
    tokenFunction: (symbol, address) =>
      `トークン ${symbol} ${address} の未知の関数がこのトークンを移動できます`,
    accountCode: "このアカウント自身のコードを全権限で実行します",
    callContract: (address, selector) => `コントラクト ${address} の関数 ${selector} を呼び出し`,
    deployContract: (address) => `コントラクト ${address} をデプロイ`,
    signInTitle: "サインインの確認",
    signInTo: (domain) => `${domain} にサインイン`,
    signInAccount: (address) => `アカウント ${address}`,
    signInUri: (uri) => `URI ${uri}`,
    signInMalformed: "サインイン要求に見えますが、有効な形式ではありません",
    messageHeading: "メッセージ：",
    omitted: (count) => `… 残り ${count} 文字は表示されていません`,
    typedApp: (name) => `アプリ：${name}`,
    typedContract: (address) => `検証コントラクト ${address}`,
    typedType: (name) => `タイプ：${name}`,
    typedUnverified: "ウォレットはこの署名が何を承認するか検証できません",
    typedField: (path, value) => `${path} = ${value}`,
    typedCommitment:
      "ハッシュまたは生のバイト列に署名します。ウォレットはそれが何を確約するか確認できません",
    typedVariant:
      "ウォレットはこの種類の署名を認識していますが、この形式は認識していません。資産の移動を承認するおそれがあります",
    typedOversize: "この型付きデータは大きすぎて全体を表示できません",
    orderGive: (amount) => `${amount} を渡す`,
    orderReceive: (recipient, amount) => `${recipient} が ${amount} を受け取る`,
    anyTokenOf: (token) => `${token} の任意のトークン`,
    tokenInSet: (token, root) => `Merkle ルート ${root} の集合に含まれる ${token} のトークン`,
    zoneRestriction: (zone) => `ゾーン ${zone} はこの注文を制限またはキャンセルできます`,
    moreItems: (count) => `… 残り ${count} 項目は表示されていません`,
    moreLines: (count) => `… 残り ${count} 行は表示されていません`,
    orderHeader: (name, maker) => `${maker} による ${name} 注文`,
    orderGiveAtMost: (amount) => `最大 ${amount} を渡す`,
    orderReceiveAtLeast: (recipient, amount) => `${recipient} が最低 ${amount} を受け取る`,
    orderExpiry: (date) => `${date}（UTC）まで有効`,
    orderNoExpiry: "有効期限なし",
    orderPartialFill: "同じレートで分割して約定できます",
    orderAllowedSender: (suffix) => `アドレスが ${suffix} で終わるテイカーのみが約定できます`,
    orderExclusiveFiller: (filler) => `${filler} が最初に約定する独占権を持ちます`,
    safeTransaction: (safe, nonce) => `Safe ${safe}、トランザクション ${nonce}`,
    safeDelegatecall: (target) => `${target} のコードを Safe の全権限で実行します（delegatecall）`,
    safeRefund: (receiver, amount, price) =>
      `${receiver ?? "実行者"} に最大 ${amount} のガス代を払い戻し、さらに呼び出しのオーバーヘッド 1 ガスあたり ${price} を支払います`,
    send: (amount, to) => `${amount} を ${to} に送金`,
    sendTokenAccount: (amount, tokenAccount, to) =>
      `アカウント ${tokenAccount} のトークン ${amount} 基本単位を ${to} に送金`,
    sendToOwner: (amount, owner, tokenAccount) =>
      `${amount} を ${owner} に送金（トークンアカウント ${tokenAccount}）`,
    sendOwnUnusual: (amount, to, path) =>
      `${amount} を通常と異なるパス ${path} のあなた自身のアドレス ${to} に送金`,
    burn: (amount) => `${amount} をバーン：使用不能な出力に送られ、失われます`,
    burnTokenAccount: (amount, account) =>
      `トークンアカウント ${account} から ${amount} をバーン：破棄されます`,
    allow: (spender, amount) => `${spender} に ${amount} の使用を承認`,
    unlimited: (asset) => `無制限の ${asset}`,
    revoke: (spender, asset) => `${spender} の ${asset} の使用上限を取り消し`,
    increase: (spender, amount) => `${spender} に ${amount} の追加使用を承認`,
    decrease: (spender, amount) => `${spender} の使用上限を ${amount} 減らす`,
    takeOnce: (spender, amount) => `${spender} に ${amount} の 1 回限りの引き出しを承認`,
    viaPermit2: "（Permit2 経由）",
    viaAllowanceHolder: "（AllowanceHolder 経由）",
    receiveMin: (amount, to) => `${to} で最低 ${amount} を受け取る`,
    platformFee: (bps, account) =>
      `Jupiter プラットフォーム手数料：${bps} bps、トークンアカウント ${account} へ`,
    settlerFee: (bps, asset, recipient) => `0x 手数料：${asset} の ${bps} bps、${recipient} へ`,
    receiveMinTokenAccount: (amount, tokenAccount) =>
      `アカウント ${tokenAccount} のトークンを最低 ${amount} 基本単位受け取る`,
    hyperliquidDeposit: (amount, dex, recipient) =>
      `${amount} をあなたの Hyperliquid ${dex === "perps" ? "無期限先物" : "現物"}アカウント ${recipient} に入金`,
    hyperliquidFee: (amount) => `Circle 手数料は最大 ${amount}`,
    until: (date) => `（期限 ${date} UTC）`,
    operatorAllow: (spender, asset) => `${spender} に ${asset} の全トークンの移動を承認`,
    operatorRevoke: (spender, asset) => `${spender} の ${asset} の全トークンへのアクセスを取り消し`,
    maxFee: (fee) => `最大手数料 ${fee}`,
    feeUnknown: "手数料不明",
    networkLine: (label) => `ネットワーク：${label}`,
    unknownEvmChain: (chainId) => `EVM チェーン ${chainId}`,
    unverifiedToken: (amount, asset) => `未検証トークン ${asset} の ${amount} 基本単位`,
    warnings: {
      "stake-lockup": () =>
        "このステークアカウントはロックされています。ロックアップ終了まで資金を移動できません",
      "sighash-single-anyonecanpay": () =>
        "署名した入力は同じ番号の出力にのみ拘束されます。トランザクションの残りは変更される可能性があります",
      "permit2-witness": () => "この許可には追加の条件（witness）が付いています",
      "delegation-replaced": (message) => message,
      "token-2022-transfer-fee": (message) => message,
      "token-2022-extension": (message) => message,
      "fiat24-internal-account": (message) =>
        `Fiat24 アカウント #${message} は発行体専用アカウント（先頭の数字が 9）で、顧客アカウントではありません — 個人への支払いではありません`,
      "fiat24-card-pull": () =>
        "Fiat24 カードコントラクトは、発行体がカード決済を承認するたびに、あなたに確認することなく、いつでもこの使用上限まで引き出せます",
      "fiat24-unlimited-approval": (role) =>
        `危険：無制限の使用上限により、Fiat24 ${role === "card" ? "カード" : "チャージ・両替"}コントラクトがこのトークンの残高をすべて引き出せます`,
      "fiat24-issuer-rate": () =>
        "レートはトランザクション実行時に Fiat24 が決めます。受取額の最低保証はありません",
      "fiat24-exact-out-unbounded": () =>
        "支払額の上限は、Fiat24 チャージ・両替コントラクトに対するあなたの使用上限だけです",
      "fiat24-payee-offchain": () =>
        "受取先の銀行口座は Fiat24 がこの受取人からオフチェーンで選びます。ウォレットは誰が支払いを受け取るか検証できません",
      "fiat24-swap-quote": () =>
        "USDC へのスワップはトランザクション内で価格が決まります。スリッページ上限は設定されていません",
      "fiat24-account-link": () =>
        "アカウントを開設すると、このアドレスは Fiat24 で確認した本人情報と恒久的に結び付けられます",
      "fiat24-account-move": (message) =>
        `危険：Fiat24 アカウント ${message} の管理権を移転します — その資金と確認済みの本人情報も含まれます`,
      "fiat24-account-burn": () =>
        "アカウントを開設すると、Fiat24 がこのアカウント番号に設定した価格で F24 がバーンされます — 上限は Fiat24 アカウントコントラクトに対するあなたの F24 使用上限です",
      "unusual-own-output": () =>
        "通常と異なるパスのあなた自身のアドレスに送った資金は、このウォレットに表示されない可能性があります",
      "unconfirmed-signer-output": (message) =>
        `危険：${message} の鍵はデバイスで一度も確認されていません — あなたのものではない可能性があります。送金する前に、デバイスでこのアカウントのアドレスを確認してください`,
    },
    bridgeLine: (network, amount, to, deadline, refundTo) =>
      `${network} へブリッジ：${to} で最低 ${amount} を受け取る。${deadline}（UTC）までに約定しない場合は ${refundTo} に返金`,
    delegateTo: (name, version) =>
      `このアカウントを ${name} v${version} に委任：コントラクトがこのアカウントに代わって呼び出しを実行できます`,
    revokeDelegation: "このアカウントのコントラクト委任を取り消し",
    stakeRole: { staker: "ステーカー", withdrawer: "引き出し" },
    stakeAuthority: (account, role, authority) =>
      `ステークアカウント ${account} の${role}権限を ${authority} に付与`,
    hlChain: { Mainnet: "Hyperliquid メインネット", Testnet: "Hyperliquid テストネット" },
    hlUsdSend: (amount, destination) => `Hyperliquid 上で ${amount} USDC を ${destination} に送金`,
    hlWithdraw: (amount, destination) =>
      `Hyperliquid ブリッジ経由で Hyperliquid から ${amount} USDC を ${destination} に出金`,
    hlWithdrawFee: "Hyperliquid は出金手数料を請求します",
    hlSpotSend: (amount, token, destination) =>
      `Hyperliquid 上でトークン ${token} の ${amount} を ${destination} に送金`,
    hlTokenId: "ウォレットはトークン名を検証できません。ID を確認してください",
    hlClassTransfer: (amount, toPerp) =>
      toPerp
        ? `${amount} USDC を Hyperliquid の現物残高から無期限先物へ移動`
        : `${amount} USDC を Hyperliquid の無期限先物残高から現物へ移動`,
    hlDex: (dex) => (dex === "" ? "無期限先物" : dex === "spot" ? "現物" : `DEX ${dex}`),
    hlSendAsset: (amount, token, sourceDex, destination, destinationDex) =>
      `トークン ${token} の ${amount} を${sourceDex}から ${destination} の${destinationDex}へ送金`,
    hlSubAccount: (address) => `サブアカウント ${address} から`,
    hlStakeDeposit: (hype) => `${hype} HYPE を現物残高からステーキングへ移動`,
    hlStakeWithdraw: (hype) =>
      `${hype} HYPE をステーキングから現物残高へ移動：Hyperliquid の 7 日間のステーキング解除待ちの後に反映されます`,
    hlDelegate: (hype, validator) => `${hype} HYPE をバリデーター ${validator} に委任`,
    hlUndelegate: (hype, validator) => `バリデーター ${validator} から ${hype} HYPE の委任を解除`,
    hlApproveAgent: (agent, name) =>
      name === undefined
        ? `エージェント ${agent}（名前なし）を承認`
        : `エージェント ${agent}（名前「${name}」）を承認`,
    hlAgentExpiry: (date) => `${date}（UTC）まで有効`,
    hlAgentNoExpiry: "名前に有効期限がありません：Hyperliquid の既定の期限が適用されます",
    hlAgentHeld: "エージェントの鍵はこのウォレットが保持しています",
    hlAgentNotHeld:
      "エージェントの鍵はこのウォレットにありません：鍵の保持者がこのアカウントで取引できます",
    hlAgentPowers:
      "エージェントは、あなたに確認することなく、このアカウントとサブアカウントで取引し、Hyperliquid 内で資金を移動できます（ボールトへの移動を含む）。出金や他のアカウントへの送金はできません。",
    hlBuilderFee: (builder, rate) =>
      `ビルダー ${builder} が各注文額の最大 ${rate} を手数料として請求することを承認`,
    pmOrderTitle: "注文の確認",
    pmExchange: (name, address) => `Polymarket ${name} ${address}`,
    pmProxyFunds: (maker) => `資金元：あなたの Polymarket プロキシウォレット ${maker}`,
    pmSafeFunds: (maker) => `資金元：あなたの Polymarket Safe ${maker}`,
    pmDepositFunds: (maker) =>
      `資金元：入金ウォレット ${maker}。この注文はその所有者の署名がある場合のみ有効です`,
    pmBuyShares: (shares, tokenId) => `結果トークン ${tokenId} を最低 ${shares} シェア購入`,
    pmPayMax: (pusd, price) => `最大 ${pusd} pUSD を支払う（価格 1 シェアあたり ${price} pUSD）`,
    pmSellShares: (shares, tokenId) => `結果トークン ${tokenId} を ${shares} シェア売却`,
    pmReceiveMin: (pusd, price) =>
      `手数料差し引き前に最低 ${pusd} pUSD を受け取る（価格 1 シェアあたり ${price} pUSD）`,
    pmFeeSetAtMatch:
      "取引手数料は注文のマッチング時に Polymarket が決めます。この署名は手数料に上限を設けません",
    pmBuilder: (hex) => `ビルダーコード ${hex}`,
    pmMetadata: (hex) => `注文メタデータ ${hex}`,
    pmAuthFor: (address) => `${address} の Polymarket API 認証情報を作成または導出`,
    pmAuthTime: (date) => `時刻 ${date}（UTC）`,
    pmAuthNonce: (nonce) => `認証情報のナンス ${nonce}`,
    pmAuthScope:
      "この認証情報は注文のキャンセルなどのアカウントリクエストを認証します。各注文には引き続きあなたの署名が必要です",
    pmBatchHeader: (wallet, nonce, deadline) =>
      `Polymarket 入金ウォレット ${wallet}、バッチ ${nonce}、${deadline}（UTC）まで有効`,
    pmReceiveAt: (amount, to, recipient) =>
      `${to}${recipient === "self" ? "（このウォレット）" : recipient === "signer" ? "（あなたのアカウント）" : ""} で ${amount} を受け取る`,
    pmRedeemWhole: (system, conditionId) =>
      `Polymarket ${system} の条件 ${conditionId} の結果 0 と結果 1 の残高をすべて償還`,
    pmRedeemShares: (shares, outcome, system, conditionId) =>
      `Polymarket ${system} の条件 ${conditionId} の結果 ${outcome} を ${shares} シェア償還`,
    pmRedeemPayout:
      "pUSD の支払額は市場のオンチェーンの決着で決まり、このウォレットに支払われます。この署名は金額を固定しません",
    pmMergeShares: (amount, system, conditionId) =>
      `Polymarket ${system} の条件 ${conditionId} の結果 0 と結果 1 を各 ${amount} シェア統合し、${amount} pUSD としてこのウォレットに支払う`,
    polymarketFunction:
      "ウォレットはこの Polymarket 呼び出しを説明できません：固定された Polymarket の担保ランプ、アダプター、V2 Router の未知の関数か、形式外の引数です",
    stakeCreate: (account, amount) => `ステークアカウント ${account} を ${amount} で作成`,
    stakeDelegate: (account, validator) =>
      `ステークアカウント ${account} をバリデーター ${validator} に委任`,
    stakeDeactivate: (account) => `ステーク ${account} を無効化`,
    stakeWithdraw: (amount, account, to) => `${account} から ${amount} を ${to} に引き出し`,
    stakeSplit: (amount, account, to) =>
      `ステークアカウント ${account} から ${amount} を ${to} に分割`,
    lidoSubmit: (amount, receive) => `Lido で ${amount} をステーキングし、約 ${receive} を受け取る`,
    lidoRequest: (amount, owner) =>
      `${amount} の出金をリクエスト：請求用 NFT は ${owner} に送られます`,
    lidoClaim: (ids) => `Lido の出金 ${ids} を請求`,
    tronFreeze: (amount, resource) => `${amount} をステーキングして${resource}を取得`,
    tronUnfreeze: (amount, resource) =>
      `${resource}の ${amount} のステーキングを解除：ネットワークの待機期間後に引き出せます`,
    tronDelegateResource: (resource, amount, receiver, lock) =>
      `ステーキングした ${amount} の${resource}を ${receiver} に委任${lock}`,
    tronLockDefault: "（既定の 86400 ブロック、約 72 時間ロック）",
    tronLock: (blocks, hours) => `（${blocks} ブロック、約 ${hours} 時間ロック）`,
    tronUndelegateResource: (resource, amount, receiver) =>
      `${receiver} に委任した、ステーキング ${amount} の${resource}を回収`,
    tronWithdrawUnfrozen: "待機期間が終了したステーキング解除済み TRX をすべて引き出し",
    tronCancelUnfreeze:
      "保留中のステーキング解除をすべて取り消して再ステーキングし、期限切れ分を引き出し",
    tronClaimRewards: "投票報酬をこのアカウントに請求",
    tronVoteHeader: "このアカウントの現在の投票をすべて次の内容に置き換え：",
    tronVote: (count, witness) => `スーパー代表 ${witness} に ${count} 票`,
    tronTakeover: (addresses) =>
      `アカウント乗っ取り：このアカウントの管理権を ${addresses.join("、")} に渡します。これらの鍵を持つ人は、このアカウントの資産をすべて移動できます。`,
    tronContract: (name) =>
      `ウォレットは TRON コントラクト ${name} に対応しておらず、その動作を表示できません`,
    tronField: "このトランザクションにはウォレットが表示できないフィールドが含まれています",
    tronPermissionKind: { owner: "オーナー", witness: "ウィットネス", active: "アクティブ" },
    tronPermission: (kind, name, threshold, keys, operations) =>
      `${kind}権限「${name}」：しきい値 ${threshold}、鍵 ${keys.map((k) => `${k.address}（重み ${k.weight}）`).join("、")}${operations === undefined ? "" : operations.length === 0 ? "、許可するトランザクションなし" : `、許可：${operations.join("、")}`}`,
    tronPermissionId: (id) => `このアカウントの権限 ${id} で署名`,
    memoHeading: "メモ：",
    memoData: (hex) => `メモデータ ${hex}`,
    memoLength: (n) => `${n} バイトのメモ`,
    tronExpires: (datetime) => `${datetime}（UTC）に失効`,
    tronFeeLimit: (fee) =>
      `エネルギーの最大手数料 ${fee}。さらにバンド幅手数料がかかる場合があります`,
    tronBandwidthFee: "バンド幅手数料またはアカウント有効化手数料がかかる場合があります",
    tronResource: { bandwidth: "バンド幅", energy: "エネルギー", "tron-power": "TRON Power" },
    authAnyone: "この署名を持っている人は誰でもこの送金を送信できます",
    authOnlyRecipient: (to) => `${to} のみがこの送金を送信できます`,
    authWindow: (after, before) =>
      after !== undefined && before !== undefined
        ? `${after} 以降 ${before} まで有効（UTC）`
        : before === undefined
          ? after === undefined
            ? "有効期限なし"
            : `${after}（UTC）以降有効、有効期限なし`
          : `${before}（UTC）まで有効`,
    authCancel: (nonce) => `未使用の送金承認 ${nonce} を取り消し：資金は移動しません`,
    morphoGrant: (x) =>
      `${x} にあなたの Morpho ポジションの管理を許可：供給した資産と担保を引き出し、担保を使って借り入れ、資金をどこにでも送れます`,
    morphoRevoke: (x) => `${x} のあなたの Morpho ポジションに対する権限を取り消し`,
    aaveCredit: (x, amount) =>
      `${x} にあなたの Aave 信用枠で最大 ${amount} の借り入れを許可：債務はあなたが負い、あなたの担保で担保されます`,
    aaveRevoke: (x, asset) => `${x} の Aave での ${asset} の借入上限を取り消し`,
    authorityUnverified: (c) =>
      `ウォレットはコントラクト ${c} を認識していません。他の権限を付与するおそれがあります`,
    snapshotAlias: (x) =>
      `${x} があなたとして Snapshot で投票、提案の作成、その他の操作を行うことを許可`,
    signatureDeadline: (date) => `この署名は ${date}（UTC）まで使用できます`,
    fcAddKey: (key, fid) =>
      `アプリ fid ${fid} の要求により、あなたの Farcaster アカウントに署名鍵 ${key} を追加：削除するまで、あなたとして投稿、リアクション、フォローができます`,
    fcKeyRequest: (fid, key) =>
      `アプリ fid ${fid} として、Farcaster ユーザーの署名鍵 ${key} をリクエスト`,
    fiat24SendToAccount: (amount, account) =>
      `${amount} を Fiat24 アカウント #${account} に送金（トランザクション実行時点の保有者が受取人）`,
    fiat24Spender: { card: "（Fiat24 カード）", deposit: "（Fiat24 チャージ・両替）" },
    fiat24Function:
      "ウォレットはこの Fiat24 呼び出しを説明できません：Fiat24 コントラクトの未知の関数か、他のコントラクトやネットワークに送られた Fiat24 関数です",
    fiat24ReceiveAtRate: (symbol) =>
      `トランザクション実行時に Fiat24 が決めるレートで ${symbol} を受け取る — 最低保証なし`,
    fiat24ExactOut: (amount, pay) =>
      `${amount} を受け取る。Fiat24 が決めるレートで ${pay} を支払う`,
    fiat24Payout: (amount) => `Fiat24 の受取人に ${amount} を銀行振込で支払い`,
    fiat24PayoutPayee: (payee) => `Fiat24 受取人 ${payee}`,
    fiat24PayoutPurpose: (purposeId) => `目的 ${purposeId}`,
    fiat24PayoutReference: (ref) => `Fiat24 参照番号 ${ref}`,
    fiat24OpenAccount: (account) => `このアドレスで Fiat24 アカウント #${account} を開設`,
    fiat24Grant:
      "これは Fiat24 アカウントへのアクセス許可です。有効期限まで、この署名を持つ人は誰でもあなたのプロフィールとカード情報を読み取り、カード、受取人、メールアドレスを変更できます。ウォレットは自ら作成した Fiat24 の許可にのみ署名します。",
    fiat24SessionTitle: "Fiat24 アカウントへのアクセスを許可",
    fiat24SessionBearer: (date) =>
      `署名アドレスの Fiat24 アカウントに対する持参人型の許可、${date}（UTC）まで有効`,
    fiat24SessionPower:
      "それまで、保持者はあなたの Fiat24 プロフィール、連絡先、カード情報を読み取り、カード、受取人、メールアドレスを作成・変更できます — メールはカードのワンタイムパスワードの送信先です",
    fiat24SessionSigns: (message) => `署名内容：${message}`,
    clearApproval: (asset, id) => `${asset} #${id} の承認をクリア`,
    delegateRevoked: (account) => `トークンアカウント ${account} の委任先を取り消し`,
  },
  spark: {
    titles: {
      transfer: "Spark 送金の確認",
      lightning: "Lightning 支払いの確認",
      exit: "出金の確認",
      onchain: "オンチェーン送金の確認",
      token: "トークン送金の確認",
    },
    send: (sats, to) => `${sats} sats を ${to} に送金`,
    pay: (sats, hash) => `${sats} sats を支払い、ペイメントハッシュ ${hash}`,
    payOpen: (hash) => `Lightning インボイスを支払い、ペイメントハッシュ ${hash}`,
    withdraw: (sats, address) => `${sats} sats を ${address} に出金`,
    maxFee: (maxFee) => `最大手数料 ${maxFee} sats`,
    sendToken: (amount, token, to) => `トークン ${token} の ${amount} を ${to} に送金`,
  },
  device: {
    clear: "デバイスにリクエスト全体が表示されます — デバイスで確認してください",
    blind: "デバイスはこのリクエストを完全には表示できません — ブラインド署名です",
  },
  cardText: {
    opName: {
      status: "カードの状態",
      add: "カードの追加",
      accounts: "アカウントの読み込み",
      health: "カードのチェック",
      "change-access": "アクセスコードの変更",
      erase: "カードの消去",
      create: "カードウォレットの作成",
      transfer: "カードへの書き込み",
      reseal: "カードの再封印",
      sign: "署名",
    },
    tapRetry: (name) => `${name} — 続けるにはもう一度カードをタッチしてください`,
    tapRetryCard: (name, card) => `${name} — 続けるにはもう一度カード ${card} をタッチしてください`,
    tapHold: (name) => `${name} — qntx カードをリーダーにかざしてください`,
    tapHoldCard: (name, card) => `${name} — カード ${card} をリーダーにかざしてください`,
    accessCode: "このカードのアクセスコードを入力",
    accessCodeCard: (card) => `カード ${card} のアクセスコードを入力`,
    lastAttempt: (base) => `${base} — 最後の試行です。間違えるとこのカードは消去されます`,
    attemptsLeft: (base, remaining) => `${base} — 残り ${remaining} 回`,
    newAccessCode:
      "新しいアクセスコードを設定（印字可能文字 8–64 文字。6–7 文字の場合は再入力が必要）",
    confirmShort: "コードが短めです — 確認のためもう一度入力してください",
    confirmAgain: "新しいアクセスコードをもう一度入力",
    shortId: "カードに印刷された短い ID を入力",
    signAny: "署名するには qntx カードをタッチしてください",
    signCard: (card) => `署名するにはカード ${card} をタッチしてください`,
    tampered: "このカードでは他の場所でコードが試されています",
    unchanged: "アクセスコードは変更されませんでした — 引き続き古いコードを使用できます",
  },
  hyperliquidAgent: {
    title: "Hyperliquid エージェントの承認",
    agent: (name, scope) => `${scope} の Hyperliquid 取引エージェント「${name}」`,
    validUntil: (day) => `${day} まで有効`,
    budget: (notional) => `買い予算：${notional}（買い注文の価格 × 数量の合計、建値通貨）`,
    leverage: (max) => `最大レバレッジ：${max}x`,
    capPerp: "最大数量、買いと売り — 無期限先物：",
    capSpot: "最大数量、買いと売り — 現物：",
    sells: "売り注文は取引所が受け付けるどの価格でも約定する可能性があります",
    remaining: (left) => `残りの買い予算：${left}`,
  },
};
