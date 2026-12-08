# Called under the distro's default user before either token read or write.
# 82 = inspect possible root-owned legacy state; 83 = unsafe path; 84 = denied.
corral_root_dir() {
    test -d "$1" && test ! -L "$1" && test -O "$1" || return 1
    mode=$(stat -c '%a' -- "$1") || return 1
    test "$((0$mode & 022))" -eq 0
}

corral_token_path() {
    config="$HOME/.config"
    dir="$config/corral"
    path="$dir/token"
    case "$HOME" in /*) ;; *) return 83 ;; esac
    uid=$(id -u) || return 84
    test -d "$HOME" && test ! -L "$HOME" && test -O "$HOME" || return 83
    if test "$uid" = 0; then
        # Imported distributions may default to root. Permit its normal home
        # without a repair, but don't run as root in a user-writable lineage.
        rest=${HOME#/}
        parent=
        test -n "$rest" && corral_root_dir / || return 83
        while test -n "$rest"; do
            name=${rest%%/*}
            case "$name" in ''|.|..) return 83 ;; esac
            parent="$parent/$name"
            corral_root_dir "$parent" || return 83
            case "$rest" in */*) rest=${rest#*/} ;; *) break ;; esac
        done
    fi
    test -x "$HOME" || return 84
    test ! -L "$config" || return 83
    if test -e "$config"; then
        test -d "$config" || return 83
        if test "$uid" = 0; then corral_root_dir "$config" || return 83; fi
        if ! test -x "$config"; then
            test -O "$config" && return 84
            return 82
        fi
    else
        test -w "$HOME" || return 84
        return 0
    fi
    test ! -L "$dir" || return 83
    if test -e "$dir"; then
        test -d "$dir" || return 83
        if test "$uid" = 0; then corral_root_dir "$dir" || return 83; fi
        test -O "$dir" || return 82
        test -w "$dir" && test -x "$dir" || return 84
    else
        if ! test -w "$config"; then
            test -O "$config" && return 84
            return 82
        fi
        return 0
    fi
    test ! -L "$path" || return 83
    if test -e "$path"; then
        test -f "$path" || return 83
        if ! test -O "$path"; then
            test "$uid" = 0 && return 83
            return 82
        fi
        test -r "$path" || return 84
    fi
}
