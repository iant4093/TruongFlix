' Keep a short stack of native views so Back restores the selected tile.
' Only read requests are ever replayed. Submissions are sent exactly once.
sub clearMenus()
    stopMonitor()
    m.panels = []
    m.panelSource = ""
    m.menuDirty = false
    m.menuPending = invalid
    m.menuAction = invalid
    m.menuTitle = false
    m.trailer = false
end sub

sub openMenus(intent as object, source = "library" as string)
    clearMenus()
    m.panelSource = source
    fetchMenu(intent, "push")
end sub

sub fetchMenu(intent as object, mode as string)
    if m.task <> invalid then return
    stopMonitor()
    if intent.view = "catalog.request" and intent.stream = true
        intent.request = createObject("roDateTime").asSeconds().toStr()+"-"+rnd(10000000).toStr()
        monitorSource(intent.request,true)
    end if
    m.menuPending = {intent:intent, mode:mode}
    request("tv",{profile:m.profile.id,key:m.key,intent:intent})
end sub

function currentMenu() as dynamic
    if m.panels.count() = 0 then return invalid
    return m.panels.peek()
end function

sub reloadMenu()
    while m.panels.count() > 0
        panel = currentMenu()
        if panel.intent <> invalid
            fetchMenu(panel.intent,"refresh")
            return
        end if
        m.panels.pop()
    end while
    leaveMenus()
end sub

sub menuReply(data as object)
    pending = m.menuPending
    m.menuPending = invalid
    if data.changed = true then m.menuDirty = true
    if data.message <> invalid then m.menuNotice = data.message
    if data.songs <> invalid
        playSelection({data:{tracks:data.songs,title:data.title,shuffle:false}})
    else if data.play <> invalid
        ' Keep the return path on this selection only. Retries reuse it, but
        ' another queue item or a handoff has its own playback target.
        if pending.intent.view = "catalog.request" and pending.intent.stream = true and pending.intent.episode <> invalid
            data.play.fromEpisodeMenu = true
        end if
        playItem(data.play,data.play.resume)
    else if data.trailer <> invalid
        playTrailer(data.trailer)
    else if data.redirect <> invalid
        fetchMenu(data.redirect,"push")
    else if data.back = true
        if m.panels.count() > 0 then m.panels.pop()
        reloadMenu()
    else if data.reload = true
        reloadMenu()
    else if data.rows <> invalid
        cursor = 0
        if pending.mode <> "push" and m.panels.count() > 0
            previous = m.panels.pop()
            if pending.mode = "refresh" then cursor = previous.cursor
        end if
        if m.panels.count() >= 9 then m.panels.shift()
        m.panels.push({intent:pending.intent,data:data,cursor:cursor})
        paintMenu()
    end if
end sub

function menuText(value as dynamic) as string
    if value = invalid then return ""
    return value.toStr()
end function

sub paintMenu()
    panel = currentMenu()
    if panel = invalid
        leaveMenus()
        return
    end if
    body = panel.data
    stopMonitor()
    if body.monitor <> invalid then monitorSource(body.monitor,false)
    if panel.cursor >= body.rows.count() or panel.cursor < 0 then panel.cursor = 0
    if body.grid = true and body.rows.count() > 0
        m.stage = "menuGrid"
        m.homeView.visible = false
        m.details.visible = false
        m.list.visible = false
        m.tabs.visible = false
        m.underline.visible = false
        m.heading.translation = [71,90]
        m.heading.width = 1100
        m.heading.text = body.title
        m.heading.visible = true
        setupGrid("Posters","Normal")
        m.grid.visible = true
        m.menuOffset = int(panel.cursor/84)*84
        nodes = createObject("roSGNode","ContentNode")
        for i = m.menuOffset to m.menuOffset + 83
            if i >= body.rows.count() then exit for
            item = body.rows[i]
            node = nodes.createChild("ContentNode")
            node.title = item.label
            node.shortDescriptionLine1 = menuText(item.badge)
            node.hdPosterUrl = picture(item.poster)
            progress = 0
            if item.progress <> invalid then progress = int(144 * item.progress)
            node.addFields({progressWidth:progress})
        end for
        m.grid.content = nodes
        m.grid.jumpToItem = panel.cursor - m.menuOffset
        m.grid.setFocus(true)
    else
        labels = []
        m.menuOffset = int(panel.cursor/84)*84
        for i = m.menuOffset to m.menuOffset+83
            if i >= body.rows.count() then exit for
            labels.push(body.rows[i].label)
        end for
        if labels.count() = 0 then labels.push("Nothing here yet    ·    Back")
        header = body.header
        m.menuHeader = header <> invalid
        rows(body.title,labels,"panel")
        if header <> invalid
            m.top.findNode("panorama").uri = picture(header.backdrop)
            m.top.findNode("artwork").uri = picture(header.poster)
            m.top.findNode("fallback").text = body.title
            m.top.findNode("eyebrow").text = menuText(header.eyebrow)
            m.top.findNode("meta").text = menuText(header.caption)
            m.top.findNode("summary").text = menuText(header.overview)
        end if
        m.list.jumpToItem = panel.cursor - m.menuOffset
    end if
    menuHighlight()
    if m.menuNotice <> invalid
        m.status.text = m.menuNotice
        m.menuNotice = invalid
    end if
end sub

sub menuHighlight()
    panel = currentMenu()
    if panel = invalid or m.task <> invalid then return
    if m.stage = "menuGrid" then i = m.menuOffset + m.grid.itemFocused else i = m.menuOffset + m.list.itemFocused
    data = panel.data
    if i < 0 or i >= data.rows.count()
        m.status.text = menuText(data.hint)
        return
    end if
    entry = data.rows[i]
    hint = menuText(data.hint)
    if entry.note <> invalid then hint = entry.note
    if m.stage = "menuGrid"
        if hint <> "" then hint = "   ·   " + hint
        hint = entry.label + hint
        if data.next <> invalid or data.previous <> invalid or data.rows.count() > 84
            hint = "Rewind / Fast Forward for pages   ·   " + hint
        end if
    end if
    if m.stage = "panel" and data.rows.count() > 84 then hint = (i+1).toStr()+" of "+data.rows.count().toStr()+"  ·  Rewind / Fast Forward for pages    "+hint
    m.status.text = hint
end sub


sub chooseMenu(i as integer, quickPlay = false as boolean)
    panel = currentMenu()
    if panel = invalid or i < 0 then return
    if i >= panel.data.rows.count()
        if not quickPlay then menuBack()
        return
    end if
    item = panel.data.rows[i]
    if quickPlay
        ' Menu rows also carry edits such as ratings and playlist changes.
        playable = item.play <> invalid or item.local <> invalid or item.command = "songs"
        if item.run <> invalid
            playable = item.run.view = "catalog.trailer" or item.run.view = "music.from" or (item.run.view = "catalog.request" and item.run.stream = true)
        end if
        if not playable then return
        if item.local <> invalid then m.quickPlay = true
    end if
    panel.cursor = i
    m.menuAction = item
    if item.ask <> invalid
        keyboard(item.ask,"menu")
    else if item.confirm <> invalid
        dialog = createObject("roSGNode","Dialog")
        dialog.title = item.label
        dialog.message = item.confirm
        dialog.buttons = ["Cancel","Confirm"]
        dialog.observeField("buttonSelected","confirmMenu")
        m.top.dialog = dialog
    else
        runMenu(item)
    end if
end sub

sub confirmMenu()
    selected = m.top.dialog.buttonSelected
    closeInfo()
    if selected = 1 then runMenu(m.menuAction)
end sub

sub menuInput(value as string)
    item = m.menuAction
    if value = "" then return
    if item.run <> invalid then item.run.text = value else item.open.text = value
    runMenu(item)
end sub

sub runMenu(item as object)
    if item.group <> invalid
        if m.panels.count() >= 9 then m.panels.shift()
        m.panels.push({data:item.group,cursor:0})
        paintMenu()
    else if item.open <> invalid
        fetchMenu(item.open,"push")
    else if item.run <> invalid
        fetchMenu(item.run,"run")
    else if item.local <> invalid
        m.menuTitle = true
        m.titleStack = []
        request("title", invalid, m.query + "&item=" + item.local)
    else if item.play <> invalid
        playItem(item.play,item.play.resume)
    else if item.info <> invalid
        notice(item.label,item.info)
    else if item.command = "songs"
        playSelection(item)
    else if item.command = "refresh"
        reloadMenu()
    else
        menuBack()
    end if
end sub

sub notice(title as string, message as string)
    dialog = createObject("roSGNode","Dialog")
    dialog.title = title
    dialog.message = message
    dialog.buttons = ["Done"]
    dialog.observeField("buttonSelected","closeInfo")
    m.top.dialog = dialog
end sub

sub leaveMenus()
    source = m.panelSource
    dirty = m.menuDirty
    clearMenus()
    if source = "music"
        musicHome()
        if dirty then request("music/library",invalid,m.query)
    else if dirty
        showLibrary()
        loadLibrary()
    else if source = "tools"
        libraryTools()
        m.list.jumpToItem = m.toolsCursor
    else if source = "title"
        showTitle(m.titleCursor)
    else if source = "episode"
        showEpisode()
    else
        showLibrary()
    end if
end sub

sub menuBack()
    if m.panels.count() > 0 then m.panels.pop()
    if m.panels.count() = 0 then leaveMenus() else paintMenu()
end sub

function menuKey(key as string) as boolean
    if key = "back"
        menuBack()
        return true
    end if
    if key = "options"
        reloadMenu()
        return true
    end if
    panel = currentMenu()
    if panel = invalid then return false
    if key = "play"
        if m.stage = "menuGrid" then i = m.grid.itemFocused else i = m.list.itemFocused
        if i >= 0 then chooseMenu(m.menuOffset + i,true)
        return true
    end if
    if key = "fastforward"
        if m.menuOffset + 84 < panel.data.rows.count()
            panel.cursor = m.menuOffset + 84
            paintMenu()
        else if panel.data.next <> invalid
            fetchMenu(panel.data.next,"replace")
        end if
        return true
    else if key = "rewind"
        if m.menuOffset > 0
            panel.cursor = m.menuOffset - 84
            paintMenu()
        else if panel.data.previous <> invalid
            fetchMenu(panel.data.previous,"replace")
        end if
        return true
    end if
    return false
end function

sub playTrailer(path as string)
    if left(path,9) <> "/trailer/" then return
    m.trailer = true
    item = createObject("roSGNode","ContentNode")
    item.url = m.host + path
    item.streamFormat = "mp4"
    m.player.content = item
    m.player.visible = true
    m.player.control = "play"
    m.top.setFocus(true)
end sub

sub stopTrailer()
    failed = m.player.state = "error"
    m.player.visible = false
    m.player.control = "stop"
    m.player.content = invalid
    m.trailer = false
    paintMenu()
    if failed then m.status.text = "This trailer is unavailable."
end sub

function trailerKey(key as string) as boolean
    if key = "back" then stopTrailer()
    if key = "play" or key = "OK"
        if m.player.state = "paused" then m.player.control = "resume" else m.player.control = "pause"
    end if
    if key = "right" then m.player.seek = m.player.position+10
    if key = "left" then m.player.seek = m.player.position-10
    return true
end function
