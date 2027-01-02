{ pkgs }:
pkgs.runCommand "activation-receipt-tests"
  {
    nativeBuildInputs = [ pkgs.git pkgs.python3 ];
    RECEIPT_HELPER = ../scripts/activation-receipt.py;
  } ''
  python3 ${./test-activation-receipt.py}
  touch "$out"
''
