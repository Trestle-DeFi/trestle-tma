// SPDX-License-Identifier: MIT
pragma solidity ^0.8.37;
import {Script, console} from "forge-std/Script.sol";
contract ForkProbe is Script {
    function run() external {
        vm.createSelectFork(vm.envString("PROBE_RPC"));
        console.log("fork ok, block:", block.number);
    }
}
