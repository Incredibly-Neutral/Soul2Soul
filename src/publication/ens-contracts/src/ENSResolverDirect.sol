// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {
    IERC165,
    IExtendedResolver,
    IAddressResolver,
    ITextResolver,
    IContentHashResolver,
    INameResolver,
    INameWrapper
} from "./ENSResolverWithCCIP.sol";

interface IRecords {
    function getAddress(bytes32 node) external view returns (address);
    function getText(bytes32 node, string calldata key) external view returns (string memory);
}

interface IENSRegistry {
    function owner(bytes32 node) external view returns (address);
}

/**
 * @title ENSResolverDirect
 * @dev ENSIP-10 wildcard resolver that reads its records on the chain it is deployed on.
 *
 * The CCIP-Read resolver on mainnet defers every answer to a gateway that calls a
 * records contract on Base. This one calls the records contract in the same block
 * and returns the value itself: no OffchainLookup, no callback, no gateway, and no
 * browser-side EIP-3668 support to depend on.
 *
 * The key convention is the one the press already writes: wrapped names read
 * `<key>_wrapped`, so `contenthash_wrapped` on a name under soul2soul.eth resolves
 * exactly as before.
 */
contract ENSResolverDirect is
    IExtendedResolver,
    IAddressResolver,
    ITextResolver,
    IContentHashResolver,
    INameResolver,
    IERC165
{
    IRecords public immutable records;
    IENSRegistry public immutable registry;
    INameWrapper public immutable nameWrapper;

    constructor(address _records, address _registry, address _nameWrapper) {
        require(_records != address(0), "records required");
        records = IRecords(_records);
        registry = IENSRegistry(_registry);
        nameWrapper = INameWrapper(_nameWrapper);
    }

    // ENSIP-10
    function resolve(bytes calldata name, bytes calldata data)
        external
        view
        override
        returns (bytes memory)
    {
        if (data.length < 4) revert("Invalid data length");
        bytes32 node = dnsNameToNodeHash(name);
        bytes4 selector = bytes4(data[0:4]);

        if (selector == 0x3b3b57de) {
            // addr(bytes32)
            return abi.encode(addrOf(node));
        }
        if (selector == 0xf1cb7e06) {
            // addr(bytes32,uint256)
            (, uint256 coinType) = abi.decode(data[4:], (bytes32, uint256));
            return addrOf(node, coinType);
        }
        if (selector == 0x59d1d43c) {
            // text(bytes32,string)
            (, string memory key) = abi.decode(data[4:], (bytes32, string));
            return abi.encode(textOf(node, key));
        }
        if (selector == 0xbc1c58d1) {
            // contenthash(bytes32)
            return abi.encode(contenthashOf(node));
        }
        if (selector == 0x691f3431) {
            // name(bytes32)
            return abi.encode(nameOf(node));
        }
        revert("Unsupported selector");
    }

    function addr(bytes32 node) external view override returns (address) {
        return addrOf(node);
    }

    function addr(bytes32 node, uint256 coinType) external view override returns (bytes memory) {
        return addrOf(node, coinType);
    }

    function text(bytes32 node, string calldata key) external view override returns (string memory) {
        return textOf(node, key);
    }

    function contenthash(bytes32 node) external view override returns (bytes memory) {
        return contenthashOf(node);
    }

    function name(bytes32 node) external view override returns (string memory) {
        return nameOf(node);
    }

    function supportsInterface(bytes4 interfaceID) external pure override returns (bool) {
        return
            interfaceID == 0x01ffc9a7 || // IERC165
            interfaceID == 0x9061b923 || // IExtendedResolver (ENSIP-10)
            interfaceID == 0x3b3b57de || // addr(bytes32)
            interfaceID == 0xf1cb7e06 || // addr(bytes32,uint256)
            interfaceID == 0x59d1d43c || // text(bytes32,string)
            interfaceID == 0xbc1c58d1 || // contenthash(bytes32)
            interfaceID == 0x691f3431; // name(bytes32)
    }

    function addrOf(bytes32 node) public view returns (address) {
        address stored = records.getAddress(node);
        if (stored != address(0)) return stored;
        return parseAddress(records.getText(node, keyFor(node, "addr")));
    }

    function addrOf(bytes32 node, uint256 coinType) public view returns (bytes memory) {
        if (coinType == 60) {
            address resolved = addrOf(node);
            if (resolved == address(0)) return new bytes(0);
            return abi.encodePacked(resolved);
        }
        string memory value = records.getText(node, keyFor(node, string.concat("addr_", toString(coinType))));
        return decodeHexOrBytes(value);
    }

    function textOf(bytes32 node, string memory key) public view returns (string memory) {
        return records.getText(node, keyFor(node, key));
    }

    function contenthashOf(bytes32 node) public view returns (bytes memory) {
        return decodeHexOrBytes(records.getText(node, keyFor(node, "contenthash")));
    }

    function nameOf(bytes32 node) public view returns (string memory) {
        return records.getText(node, keyFor(node, "name"));
    }

    /** Wrapped names store `<key>_wrapped`; the press writes that suffix today. */
    function keyFor(bytes32 node, string memory key) internal view returns (string memory) {
        return isWrapped(node) ? string.concat(key, "_wrapped") : key;
    }

    function isWrapped(bytes32 node) public view returns (bool) {
        if (address(nameWrapper) == address(0)) return false;
        try nameWrapper.isWrapped(node) returns (bool wrapped) {
            return wrapped;
        } catch {
            try registry.owner(node) returns (address nodeOwner) {
                return nodeOwner == address(nameWrapper);
            } catch {
                return false;
            }
        }
    }

    /** `0x`-prefixed values decode; anything else is returned as its own bytes. */
    function decodeHexOrBytes(string memory value) internal pure returns (bytes memory) {
        bytes memory raw = bytes(value);
        if (raw.length >= 2 && raw[0] == 0x30 && raw[1] == 0x78) {
            return hexStringToBytes(substring(value, 2, raw.length - 2));
        }
        return raw;
    }

    function parseAddress(string memory addressStr) internal pure returns (address) {
        bytes memory raw = bytes(addressStr);
        if (raw.length != 42) return address(0);
        if (raw[0] != 0x30 || raw[1] != 0x78) return address(0);
        bytes memory decoded = hexStringToBytes(substring(addressStr, 2, 40));
        return address(uint160(bytes20(decoded)));
    }

    function hexStringToBytes(string memory s) internal pure returns (bytes memory) {
        bytes memory ss = bytes(s);
        if (ss.length == 0) return new bytes(0);
        if (ss.length % 2 != 0) return new bytes(0);
        bytes memory out = new bytes(ss.length / 2);
        for (uint256 i = 0; i < ss.length / 2; ++i) {
            out[i] = bytes1(fromHexChar(uint8(ss[2 * i])) * 16 + fromHexChar(uint8(ss[2 * i + 1])));
        }
        return out;
    }

    function fromHexChar(uint8 c) internal pure returns (uint8) {
        if (c >= 48 && c <= 57) return c - 48;
        if (c >= 97 && c <= 102) return 10 + c - 97;
        if (c >= 65 && c <= 70) return 10 + c - 65;
        return 0;
    }

    function toString(uint256 value) internal pure returns (string memory) {
        if (value == 0) return "0";
        uint256 temp = value;
        uint256 digits;
        while (temp != 0) {
            digits++;
            temp /= 10;
        }
        bytes memory buffer = new bytes(digits);
        while (value != 0) {
            digits -= 1;
            buffer[digits] = bytes1(uint8(48 + (value % 10)));
            value /= 10;
        }
        return string(buffer);
    }

    function substring(string memory str, uint256 start, uint256 length) internal pure returns (string memory) {
        bytes memory raw = bytes(str);
        if (start >= raw.length) return "";
        if (start + length > raw.length) length = raw.length - start;
        bytes memory out = new bytes(length);
        for (uint256 i = 0; i < length; i++) out[i] = raw[start + i];
        return string(out);
    }

    function dnsNameToNodeHash(bytes calldata name) internal pure returns (bytes32) {
        if (name.length == 0) return bytes32(0);
        return namehash(name, 0);
    }

    function namehash(bytes calldata name, uint256 offset) internal pure returns (bytes32 node) {
        if (offset >= name.length) return bytes32(0);
        uint256 labelLength = uint256(uint8(name[offset]));
        if (labelLength == 0) return bytes32(0);
        bytes memory label = name[offset + 1:offset + 1 + labelLength];
        bytes32 parentNode = namehash(name, offset + 1 + labelLength);
        return keccak256(abi.encodePacked(parentNode, keccak256(label)));
    }
}
