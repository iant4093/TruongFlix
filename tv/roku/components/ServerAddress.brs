' Only accept HTTP(S) origins. A scheme means the caller chose its default
' port. Without a scheme a bare machine name uses the TruongFlix port.
function addressFor(text as string) as string
    value = lcase(text.trim())
    if right(value,1) = "/" then value = left(value,len(value)-1)
    if value = "" or len(value) > 300 then return ""
    bare = instr(1,value,"://") = 0
    if bare then value = "http://" + value
    origin = createObject("roRegex","^(https?://)([a-z0-9.-]+|\[[a-f0-9:]+\])(:[0-9]{1,5})?$","").match(value)
    if origin.count() < 3 then return ""
    host = origin[2]
    if left(host,1) = "["
        if not ipv6Host(mid(host,2,len(host)-2)) then return ""
    else if createObject("roRegex","^[0-9.]+$","").isMatch(host)
        if not ipv4Host(host) then return ""
    else
        label = "[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?"
        if len(host) > 253 or not createObject("roRegex","^"+label+"(\."+label+")*$","").isMatch(host) then return ""
    end if
    if origin.count() > 3 and origin[3] <> ""
        port = val(mid(origin[3],2))
        if port < 1 or port > 65535 then return ""
    else if bare
        value += ":8732"
    end if
    return value
end function

function ipv4Host(host as string) as boolean
    if not createObject("roRegex","^([0-9]{1,3}\.){3}[0-9]{1,3}$","").isMatch(host) then return false
    for each part in host.tokenize(".")
        if val(part) > 255 or (len(part) > 1 and left(part,1) = "0") then return false
    end for
    return true
end function

function ipv6Host(host as string) as boolean
    gap = instr(1,host,"::")
    if gap > 0 and instr(gap+1,host,"::") > 0 then return false
    if left(host,1) = ":" and gap <> 1 then return false
    if right(host,1) = ":" and right(host,2) <> "::" then return false
    parts = host.tokenize(":")
    for each part in parts
        if len(part) > 4 then return false
    end for
    return (gap = 0 and parts.count() = 8) or (gap > 0 and parts.count() < 8)
end function

function validServerInfo(info as dynamic) as boolean
    if type(info) <> "roAssociativeArray" then return false
    if getInterface(info.type,"ifString") = invalid or getInterface(info.version,"ifInt") = invalid then return false
    if info.type <> "truongflix" or info.version <> 1 then return false
    if getInterface(info.id,"ifString") = invalid or getInterface(info.name,"ifString") = invalid then return false
    if not createObject("roRegex","^[0-9a-f]{32}$","").isMatch(info.id) then return false
    if len(info.name) > 80 or info.name.trim() = "" then return false
    if createObject("roRegex","[\x00-\x1f\x7f]","").isMatch(info.name) then return false
    if getInterface(info.port,"ifInt") = invalid then return false
    return info.port >= 1 and info.port <= 65535
end function
