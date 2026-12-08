# onekey-cli-qa

可长期复用的 **无 Web / 纯 CLI 驱动 OneKey 硬件钱包自动化测试框架**：

> **`onekey-hw` CLI（USB / BLE 直连） ⇒ 模块化测试用例集 ⇒ 可选 MCP OCR+机械臂无人值守确认 ⇒ JSON / Markdown 报告**

本子项目完全解耦于 Electron / Web 浏览器，直接对接 [OneKeyHQ/hardware-js-sdk](https://github.com/OneKeyHQ/hardware-js-sdk) 中的 `@onekeyfe/hardware-cli` (`onekey-hw`)，并同步复用了 `packages/connect-examples/expo-example/src/testTools/` 下的官方测试数据集与多设备兼容性规则。

---

## 核心特性

1. **零 Web 依赖**：全程通过 `onekey-hw` CLI（`node-usb` / BLE）直接与硬件设备通讯。
2. **多机型 & 协议自适应**：内置 8 款 OneKey 设备 Profile（`classic`、`classic1s`、`classicpure`、`mini`、`touch`、`pro`、`pro2`、`neo`）以及 `@onekeyfe/hd-core` 的 Protocol `V1` / `V2` 方法合约，自动识别当前接入机型并按规则将不支持的用例标记为 `SKIP`。
3. **11 大模块化测试套件**：
   - `device-info`：设备发现、Features、Runtime/Settings/Firmware 状态与真伪校验
   - `create-wallet-verify`：**创建新钱包全链路闭环验证**——重置设备 → MCP OCR+机械臂创建新钱包（支持 12/18/24 词）→ OCR 自动记录并校验 BIP39 助记词 → 通过 `onekey-hw` CLI 获取多链硬件地址并与 SDK 派生地址逐条比对
   - `address-smoke`：全链地址冒烟测试（V2 18 链 / V1 最多 26 链）
   - `mnemonic-address`：**Mnemonic Address Validation（对应 Hardware Example「助记词地址测试」）**——纯本地离线派生多链预期地址，并与硬件实测地址逐条比对
   - `address-batch`：官方 36 组 BIP39 固定助记词批量地址数据集校验
   - `pubkey`：多链公钥获取与官方 36 组公钥数据集校验
   - `chain-methods`：官方 BTC / ETH / SOL / ADA / DOT 全方法测试（地址、公钥、消息签名、交易签名、EIP-712、EIP-7702、验签等）
   - `security-check`：官方 34 组盲签 / CoinType 安全检查正反用例矩阵
   - `passphrase`：标准钱包重复性验证与隐藏钱包（Passphrase）地址隔离验证
   - `slip39`：官方 20 组 SLIP39 地址数据集校验
   - `functional`：固件检查、Bootloader 检查与可选锁屏功能测试
4. **双确认模式（人工 / 机械臂无人值守）**：
   - `--confirm manual`：终端提示，由测试人员在设备上手动输入 PIN / 点击确认。
   - `--confirm auto-arm`：直连 `qa-auto-hardware` MCP Server (`http://localhost:3847/mcp`)，监听 `onekey-hw` stderr 事件，通过 **OCR + Homography 标定** 自动识别动态/固定 PIN 键盘输入密码并完成签名确认，全程无人值守。
5. **一键同步官方数据集**：运行 `npm run sync-datasets` 即可从本地 `hardware-js-sdk` 仓库拉取最新 `expo-example` 测试用例。

---

## 快速开始

### 1. 安装与构建

```bash
cd onekey-cli-qa
npm install
npm run build
```

确保 `hardware-js-sdk` 中的 `@onekeyfe/hardware-cli` 已构建（或全局已安装 `onekey-hw`）：

```bash
cd ../hardware-js-sdk
npx lerna run build --scope=@onekeyfe/hardware-cli --include-dependencies
```

### 2. 同步官方 `hardware-example` 测试数据集

```bash
cd onekey-cli-qa
npm run sync-datasets -- --sdk-dir /path/to/hardware-js-sdk
```

### 3. 查看设备、套件、数据集与兼容性矩阵

```bash
node dist/index.js list-devices
node dist/index.js list-suites
node dist/index.js list-datasets
node dist/index.js matrix --device all
node dist/index.js probe
```

### 4. 运行测试套件

```bash
# 快速冒烟（device-info + address-smoke + pubkey），配合机械臂自动解锁
node dist/index.js run --suite smoke --confirm auto-arm --pin 1111

# 创建新钱包全链路闭环验证（重置 -> 机械臂创建 12/18/24 词钱包 -> OCR 记录助记词 -> CLI 多链地址比对）
node dist/index.js run --suite create-wallet-verify --word-count 12 --confirm auto-arm --pin 1111

# Mnemonic Address Validation（离线派生 + 硬件实测逐条比对）
node dist/index.js run \
  --suite mnemonic-address \
  --mnemonic "word1 word2 ... word12" \
  --variants 0,1,25,2147483646,2147483647 \
  --confirm auto-arm --pin 1111

# 使用 mnemonics.local.json 中的助记词键名
node dist/index.js run --suite mnemonic-address --mnemonic-key mnemonic_12_1 --confirm auto-arm

# 官方固定助记词地址批量校验（36 组数据集任选）
node dist/index.js run --suite address-batch --dataset one-normal-12 --confirm auto-arm

# 链方法测试（仅非交互只读方法，或指定签名方法配合机械臂自动确认）
node dist/index.js run --suite chain-methods --chains eth,btc,sol --readonly --confirm auto-arm
node dist/index.js run --suite chain-methods --chains eth,sol --methods evmSignMessage,solSignMessage --confirm auto-arm

# 安全检查（CoinType 越权拒绝验证，--readonly 仅跑负向拒绝用例无需点击）
node dist/index.js run --suite security-check --chains eth,sol,sui --readonly --confirm auto-arm

# 任意机型干跑预览（无需连接设备即可检查兼容性和执行计划）
node dist/index.js run --suite all --device classic --dry-run
node dist/index.js run --suite all --device neo --dry-run
```

---

## 扩展指南

- **新增机型**：在 `src/devices/compatibility.ts` 的 `DEVICE_PROFILES` 和 `DEVICE_OVERRIDES` 中注册即可。
- **新增测试模块**：在 `src/suites/` 下新建实现 `TestSuiteDefinition` 的文件，并在 `src/suites/index.ts` 注册。
- **自定义 CLI 路径**：通过 `--cli-bin <path>` 或环境变量 `ONEKEY_CLI_BIN=/path/to/onekey-hw` 指定。
