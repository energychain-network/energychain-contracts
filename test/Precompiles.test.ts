import { expect } from "chai";
import { ethers, network } from "hardhat";

/**
 * Hardhat-only unit tests for the read-only precompile surfaces and the
 * EnergyVppGateway demo contract.
 *
 * Real precompiles only exist on the energychain runtime, so we install
 * mock precompiles at the same fixed addresses (0x0900, 0x0901) using
 * hardhat_setCode. The Energy precompile is now READ-ONLY — submissions
 * must go through a Cosmos-native MsgSubmitEnergyData. The mock exposes a
 * test-only `seedRecord` helper so tests can drive both positive and
 * negative read scenarios without a Cosmos backend.
 *
 * For an end-to-end sanity test against a real chain, see
 * scripts/test_precompiles.ts.
 */

const ENERGY_PRECOMPILE = "0x0000000000000000000000000000000000000900";
const IDENTITY_PRECOMPILE = "0x0000000000000000000000000000000000000901";

async function installMockAt(addr: string, contractName: string) {
  // Deploy the mock to a throw-away address so we can grab its runtime code,
  // then splice that code into the precompile address. hardhat_setCode
  // installs only runtime bytecode; constructor side-effects are irrelevant
  // because the mock's storage starts empty either way.
  const factory = await ethers.getContractFactory(contractName);
  const tmp = await factory.deploy();
  await tmp.waitForDeployment();
  const tmpAddr = await tmp.getAddress();
  const runtimeCode = await ethers.provider.getCode(tmpAddr);
  await network.provider.send("hardhat_setCode", [addr, runtimeCode]);
}

describe("Precompiles (read-only) & EnergyVppGateway", function () {
  let deployer: any;
  let vpp: any;
  let outsider: any;
  let gateway: any;
  let mockEnergy: any;
  let mockIdentity: any;

  beforeEach(async function () {
    [deployer, vpp, outsider] = await ethers.getSigners();

    await installMockAt(ENERGY_PRECOMPILE, "MockEnergyPrecompile");
    await installMockAt(IDENTITY_PRECOMPILE, "MockIdentityPrecompile");

    mockEnergy = await ethers.getContractAt(
      "MockEnergyPrecompile",
      ENERGY_PRECOMPILE
    );
    mockIdentity = await ethers.getContractAt(
      "MockIdentityPrecompile",
      IDENTITY_PRECOMPILE
    );

    const gw = await ethers.getContractFactory("EnergyVppGateway");
    gateway = await gw.deploy();
    await gateway.waitForDeployment();
  });

  describe("Energy precompile ABI (read-only invariant)", function () {
    it("does not expose submitEnergyData on IEnergy", async function () {
      // Construct an IEnergy interface and verify only getEnergyData exists.
      // If a future change re-introduces a write method, this test will fail.
      const IEnergyArtifact = await import(
        "../artifacts/contracts/precompiles/IEnergy.sol/IEnergy.json"
      );
      const iface = new ethers.Interface(IEnergyArtifact.abi as any);
      const fragments = iface.fragments.filter((f: any) => f.type === "function");
      const names = fragments.map((f: any) => f.name);
      expect(names).to.deep.equal(["getEnergyData"]);
      const fn: any = iface.getFunction("getEnergyData");
      expect(fn.stateMutability).to.equal("view");
    });

    it("calling submitEnergyData via raw calldata reverts (selector unknown)", async function () {
      // selector for submitEnergyData(string,string,string) on the OLD ABI
      const oldSelector = ethers.id(
        "submitEnergyData(string,string,string)"
      ).slice(0, 10);
      // Pad with zeros so the call is at least 4 bytes; mock has no fallback,
      // so the call must fail.
      await expect(
        deployer.sendTransaction({
          to: ENERGY_PRECOMPILE,
          data: oldSelector + "0".repeat(64 * 3),
          gasLimit: 200000,
        })
      ).to.be.reverted;
    });

    it("getEnergyData returns seeded record", async function () {
      const dataHash = ethers.keccak256(ethers.toUtf8Bytes("payload-1"));
      await mockEnergy.seedRecord({
        id: "energy-1",
        category: "solar",
        submitter: "energy1exampleaddress",
        dataHash,
        metadata: "{}",
        blockHeight: 100,
        timestamp: 1700000000,
      });

      const [data, found] = await mockEnergy.getEnergyData("energy-1");
      expect(found).to.be.true;
      expect(data.dataHash).to.equal(dataHash);
      expect(data.category).to.equal("solar");
      expect(data.submitter).to.equal("energy1exampleaddress");
    });

    it("returns found=false for unknown ids", async function () {
      const [, found] = await mockEnergy.getEnergyData("energy-999");
      expect(found).to.be.false;
    });
  });

  describe("Identity precompile ABI (read-only)", function () {
    it("seeded identity is queryable by EVM address", async function () {
      await mockIdentity.setIdentity(vpp.address, "vpp", "active", "Acme VPP");

      const [ident, found] = await mockIdentity.getIdentityByEvmAddress(
        vpp.address
      );
      expect(found).to.be.true;
      expect(ident.role).to.equal("vpp");
      expect(ident.status).to.equal("active");
      expect(ident.name).to.equal("Acme VPP");

      expect(await mockIdentity.hasRole(ident.addr, "vpp")).to.be.true;
      expect(await mockIdentity.hasRole(ident.addr, "user")).to.be.false;
      expect(await mockIdentity.isRegistered(ident.addr)).to.be.true;
    });

    it("returns false for unknown addresses", async function () {
      const [, found] = await mockIdentity.getIdentityByEvmAddress(
        outsider.address
      );
      expect(found).to.be.false;
    });
  });

  describe("EnergyVppGateway", function () {
    it("requireActiveVpp reverts for unregistered caller", async function () {
      await expect(
        gateway.connect(outsider).requireActiveVpp()
      ).to.be.revertedWithCustomError(gateway, "NotRegisteredVpp");
    });

    it("requireActiveVpp reverts for wrong role", async function () {
      await mockIdentity.setIdentity(outsider.address, "user", "active", "User");
      await expect(
        gateway.connect(outsider).requireActiveVpp()
      ).to.be.revertedWithCustomError(gateway, "NotRegisteredVpp");
    });

    it("requireActiveVpp reverts for inactive vpp", async function () {
      await mockIdentity.setIdentity(vpp.address, "vpp", "revoked", "Acme VPP");
      await expect(
        gateway.connect(vpp).requireActiveVpp()
      ).to.be.revertedWithCustomError(gateway, "NotRegisteredVpp");
    });

    it("requireActiveVpp succeeds for active vpp", async function () {
      await mockIdentity.setIdentity(vpp.address, "vpp", "active", "Acme VPP");
      // Static call should not revert.
      await gateway.connect(vpp).requireActiveVpp();
    });

    it("fetch returns the seeded record without auth", async function () {
      const dataHash = ethers.keccak256(ethers.toUtf8Bytes("payload-2"));
      await mockEnergy.seedRecord({
        id: "energy-7",
        category: "wind",
        submitter: "energy1foobar",
        dataHash,
        metadata: "{}",
        blockHeight: 12,
        timestamp: 1700000001,
      });
      const [data, found] = await gateway.fetch("energy-7");
      expect(found).to.be.true;
      expect(data.category).to.equal("wind");
    });

    it("fetchAsVpp gates reads on identity", async function () {
      const dataHash = ethers.keccak256(ethers.toUtf8Bytes("payload-3"));
      await mockEnergy.seedRecord({
        id: "energy-8",
        category: "battery",
        submitter: "energy1foobar",
        dataHash,
        metadata: "{}",
        blockHeight: 12,
        timestamp: 1700000002,
      });
      await expect(
        gateway.connect(outsider).fetchAsVpp("energy-8")
      ).to.be.revertedWithCustomError(gateway, "NotRegisteredVpp");

      await mockIdentity.setIdentity(vpp.address, "vpp", "active", "Acme VPP");
      const [data, found] = await gateway.connect(vpp).fetchAsVpp("energy-8");
      expect(found).to.be.true;
      expect(data.category).to.equal("battery");
    });
  });
});
