// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";

/// @title ReentrantToken
/// @notice Malicious ERC-20 for tests: every balance update can call back into a target contract.
/// @dev Arm it with a target and calldata. When `bubble` is true the inner revert is re-thrown,
///      otherwise the outcome of the inner call is recorded so tests can inspect it.
///      `execute` lets the token itself act as a TipJar user (recipient and caller).
contract ReentrantToken is ERC20 {
    address public target;
    bytes public payload;
    bool public bubble;

    bool public lastCallSucceeded;
    bytes public lastReturnData;
    uint256 public reentryAttempts;

    bool private _inHook;

    constructor() ERC20("Reentrant Token", "REENT") {}

    function decimals() public pure override returns (uint8) {
        return 6;
    }

    function mint(address to, uint256 amount) external {
        _mint(to, amount);
    }

    function arm(address target_, bytes calldata payload_, bool bubble_) external {
        target = target_;
        payload = payload_;
        bubble = bubble_;
    }

    function disarm() external {
        target = address(0);
    }

    function execute(address callee, bytes calldata data) external returns (bytes memory) {
        (bool ok, bytes memory ret) = callee.call(data);
        if (!ok) {
            assembly {
                revert(add(ret, 32), mload(ret))
            }
        }
        return ret;
    }

    function _update(address from, address to, uint256 value) internal override {
        super._update(from, to, value);
        if (target == address(0) || _inHook) return;

        _inHook = true;
        reentryAttempts += 1;
        (bool ok, bytes memory ret) = target.call(payload);
        _inHook = false;

        lastCallSucceeded = ok;
        lastReturnData = ret;
        if (!ok && bubble) {
            assembly {
                revert(add(ret, 32), mload(ret))
            }
        }
    }
}
